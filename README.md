# R&M's Rocks and Minerals

Home page, searchable specimen gallery, a page for each specimen, and a password-protected
admin page at `/admin`. Node (Express) and Postgres, with photos stored on a Railway volume.

## Variables

Add these three to the **web service** (not the Postgres service) in Railway:

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}`, typed exactly like that. `Postgres` must match the name of your database service. |
| `ADMIN_PASSWORD` | The password you will sign in with. At least 12 characters. |
| `SESSION_SECRET` | A long random string, at least 32 characters. Make one with `openssl rand -hex 32`. |

Two more are optional:

| Variable | Value |
| --- | --- |
| `STRIPE_SECRET_KEY` | Turns on the Buy buttons. In Stripe, under Developers, API keys, copy the secret key. `sk_test_...` takes pretend payments, `sk_live_...` real ones. |
| `CONTACT_EMAIL` | The address visitors should write to. Shown publicly in the footer. While it is not set, the contact section and menu link are hidden. |

Railway sets these itself, so do not add them: `PORT`, `RAILWAY_ENVIRONMENT_NAME`, and
`RAILWAY_VOLUME_MOUNT_PATH` (appears once a volume is attached).

## Deploy on Railway

1. Put this folder in a GitHub repository.
2. In Railway, create a project and deploy that repository. The first deploy will stop with a
   list of what is missing. That is expected until steps 3 to 5 are done.
3. Add a Postgres database to the same project.
4. Right-click the project canvas, add a volume, attach it to the web service and set the mount
   path to `/data`.
5. On the web service, add the three variables above and deploy the changes.
6. In the web service's settings, set the healthcheck path to `/healthz`, and generate a public
   domain under networking.
7. Open the site, follow **Admin** in the footer and sign in.

Railway recognizes the Node app and runs `npm start`. There is no `railway.json` because Railway
no longer accepts that file for new services. The database tables are created on startup.

If a deploy fails, its logs say which variable or volume is missing.

## Selling

1. In Stripe, create a product with a one-time US dollar price and copy its ID (`prod_...`, or the price's `price_...`).
2. On the specimen's admin page, paste the ID and enter the price, then save. A Buy button appears.

- With a product ID, buyers pay the price typed on the site. With a price ID, the two must match. A blank price is filled in from Stripe.
- Each specimen is one of a kind. While someone is paying it is held for them for about 30 minutes, and it is marked Sold once paid. Uncheck Sold to sell it again.
- Buyers pay by card and enter a US shipping address, which appears with the payment in Stripe.
- No shipping cost or sales tax is added.

## Good to know

- Photos are saved as WebP, up to 2000 px on the long side, with location data removed. Keep your originals.
- The home page search looks at name and place. The color tabs use the Color field in the admin form.
- One specimen is featured at a time. If none is ticked, the most recently saved one is shown.
- iPhone HEIC files cannot be read. Export them as JPEG first.
- Turn on backups for both the volume and the database: photos live in one, specimen details in the other.
- Changing `ADMIN_PASSWORD` or `SESSION_SECRET` signs everyone out. A sign-in lasts 7 days.

## Run it on your computer

Needs Node 22 or newer and Postgres.

    npm install
    cp .env.example .env     # then fill it in
    npm run dev              # http://localhost:3000

Tests need an empty database: `TEST_DATABASE_URL=postgres://... npm test`
