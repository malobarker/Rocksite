import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ffmpegPath from 'ffmpeg-static';

const MAX_PIXELS = 1280; // the longest side of the finished video
const MAX_MINUTES = 5;
const MAX_ATTEMPTS = 3;
const TIME_LIMIT = 30 * 60 * 1000;

/** Runs ffmpeg and returns what it printed. */
function ffmpeg(args, okToFail = false) {
  return new Promise((resolve, reject) => {
    // Only local files may be read: a video file can otherwise point at web addresses.
    // Few threads, because each one needs memory and servers can have dozens of cores.
    const child = spawn(ffmpegPath, ['-hide_banner', '-nostdin', '-y', '-filter_threads', '2',
      '-protocol_whitelist', 'file', '-threads', '2', ...args],
      { stdio: ['ignore', 'ignore', 'pipe'], timeout: TIME_LIMIT, killSignal: 'SIGKILL' });
    let output = '';
    child.stderr.on('data', (data) => { output = (output + data).slice(-20_000); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0 || okToFail) resolve(output);
      else reject(new Error(`ffmpeg stopped (${code}): ${output.trim().split('\n').slice(-3).join(' ')}`));
    });
  });
}

/**
 * Turns uploaded videos into MP4s that play in every browser, one at a time in the background.
 * Making a new file also drops the location a phone stores in the original.
 */
export function videoStore({ dir, pool, photos }) {
  const incoming = `${dir}-incoming`; // never public, because originals may hold a location
  const original = (key) => path.join(incoming, key);
  const finished = (key) => path.join(dir, `${key}.mp4`);

  async function removeFiles({ key, poster_key: poster }) {
    await Promise.all([fs.rm(original(key), { force: true }), fs.rm(finished(key), { force: true })]);
    if (poster) await photos.remove(poster);
  }

  async function convert(key) {
    const info = await ffmpeg(['-i', original(key)], true); // "fails" because no output is asked for
    if (!/Stream #.*Video:/.test(info)) throw new Error('No video found in the file');
    const [, h, m, s] = info.match(/Duration: (\d+):(\d+):(\d+)/) || [];
    if (Number(h) * 3600 + Number(m) * 60 + Number(s) > MAX_MINUTES * 60) throw new Error('TOO_LONG');

    // Phones often film in HDR, which looks gray on ordinary screens unless its colors are converted.
    const hdr = /Video:.*(arib-std-b67|smpte2084)/.test(info);
    const scale = `scale='min(${MAX_PIXELS},iw)':'min(${MAX_PIXELS},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;
    const colors = hdr
      ? 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,'
      : '';
    const poster = path.join(os.tmpdir(), `${key}.png`);
    try {
      await ffmpeg(['-i', original(key), '-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1', '-map_chapters', '-1',
        '-vf', `${scale},${colors}format=yuv420p`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
        '-threads', '2', '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-movflags', '+faststart', finished(key)]);
      await ffmpeg(['-i', finished(key), '-vf', 'thumbnail=50', '-frames:v', '1', poster]);
      return await photos.save(poster);
    } finally {
      await fs.rm(poster, { force: true });
    }
  }

  async function processNext() {
    // Counting the try first means a video that crashes the site cannot do so forever.
    const { rows: [video] } = await pool.query(
      `UPDATE videos SET attempts = attempts + 1 WHERE id = (
         SELECT id FROM videos WHERE status = 'processing' ORDER BY id LIMIT 1) RETURNING *`);
    if (!video) return false;
    let result = { status: 'failed', error: 'This video could not be read. Try exporting it as MP4.' };
    if (video.attempts <= MAX_ATTEMPTS) {
      try {
        const poster = await convert(video.key);
        result = { status: 'ready', error: '', poster };
      } catch (err) {
        console.error('Video could not be processed:', err.message);
        if (err.message === 'TOO_LONG') result.error = `Videos can be up to ${MAX_MINUTES} minutes long.`;
        await fs.rm(finished(video.key), { force: true });
      }
    }
    const { rowCount } = await pool.query(
      `UPDATE videos SET status = $2, error = $3, poster_key = $4, width = $5, height = $6 WHERE id = $1`,
      [video.id, result.status, result.error, result.poster?.key, result.poster?.width, result.poster?.height]);
    await fs.rm(original(video.key), { force: true });
    // The specimen or video was deleted meanwhile.
    if (!rowCount) await removeFiles({ key: video.key, poster_key: result.poster?.key });
    return true;
  }

  let queue = Promise.resolve();
  /** Works through every waiting video. */
  function processAll() {
    queue = queue.then(async () => { while (await processNext()); })
      .catch((err) => console.error('Video processing stopped:', err.message));
    return queue;
  }

  return {
    dir,
    prepare: () => Promise.all([dir, incoming].map((d) => fs.mkdir(d, { recursive: true }))),
    processAll,
    removeFiles,

    /** Keeps the original on the volume until it is converted, so a restart does not lose it. */
    async add(specimenId, { path: source, name }) {
      const key = randomUUID();
      try {
        await fs.copyFile(source, original(key));
        await pool.query('INSERT INTO videos (specimen_id, key, name) VALUES ($1, $2, $3)', [specimenId, key, name]);
      } catch (err) {
        await fs.rm(original(key), { force: true });
        throw err;
      }
    },

    async remove(specimenId, id) {
      const { rows: [video] } = await pool.query(
        'DELETE FROM videos WHERE specimen_id = $1 AND id = $2 RETURNING *', [specimenId, id]);
      if (video) await removeFiles(video);
    },
  };
}
