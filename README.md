# R&M's Rocks and Minerals

Home page, searchable specimen gallery, a page for each specimen, and a password-protected
admin page at `/admin`. Node (Express) and Postgres, with photos and videos stored on a Railway volume.

## Variables

Add these three to the **web service** (not the Postgres service) in Railway:

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}`, typed exactly like that. `Postgres` must match the name of your database service. |
| `ADMIN_PASSWORD` | The password you will sign in with. At least 12 characters. |
| `SESSION_SECRET` | A long random string, at least 32 characters. Make one with `openssl rand -hex 32`. |

These are optional. The shop needs the Stripe and Shippo keys before anything can be bought:

| Variable | Value |
| --- | --- |
| `STRIPE_SECRET_KEY` | Takes payments. In Stripe, under Developers, API keys, copy the secret key. `sk_test_...` takes pretend payments, `sk_live_...` real ones. |
| `STRIPE_WEBHOOK_SECRET` | Lets Stripe tell the site that a payment went through. See Selling, step 2. Starts with `whsec_`. |
| `SHIPPO_API_KEY` | Gets shipping prices. In Shippo, under Settings, API, copy the token. `shippo_test_...` gives test prices, `shippo_live_...` real ones. |
| `RESEND_API_KEY` | Sends you an email for each order. Sign up at resend.com with the address that should get the emails, then create an API key (`re_...`). |
| `ORDER_EMAIL` | Where order emails go. Must be the address you signed up to Resend with. Never shown on the site. |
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

1. In the admin page, open **Shipping settings** and enter your ship from address and handling fee.
2. In Stripe, under Developers, Webhooks, add an endpoint for `https://YOUR-DOMAIN/webhooks/stripe` with the events
   `checkout.session.completed` and `checkout.session.expired`. Copy its signing secret into `STRIPE_WEBHOOK_SECRET`.
   Test and live mode each need their own endpoint and secret.
3. On the specimen's admin page, enter the price, packed weight and box size.

Every unsold specimen with a price has an Add to cart button. Customers can pay once the steps above are done.
While signed in, you see what is still missing on each specimen's page.

- Nothing needs to be created in Stripe for each specimen. Its name, photo and price are sent from this site.
- A specimen is marked Sold when Stripe's webhook confirms the payment. The site also asks Stripe every two minutes about open checkouts, in case a message is missed.
- Each specimen is one of a kind. While someone is paying it is held for them for about 30 minutes. Uncheck Sold to sell it again.
- The payment in Stripe shows the buyer's address, the shipping service and box they paid for, and the packed weight.
- No sales tax is added.

### Orders

**Orders** in the admin menu lists each paid order with the address to ship to, what to pack, the shipping service the
buyer paid for, their email and phone, and a Mark as shipped button. Orders are read from Stripe, so one placed before
this page existed, up to 30 days back, appears too. Email alerts for orders under a week old are sent once both
variables above are set.

### Shipping prices

- Buyers enter a US address and choose from the three cheapest prices Shippo returns, with delivery times.
- An order of several rocks (up to 10) ships in one box: weights are added, and the box is the smallest found that holds all of their boxes side by side or stacked.
- The cheapest USPS flat rate box the packed order fits inside, up to 70 lbs, is priced as well.
- The handling fee is added once per order to every price.
- Prices are kept for an hour. Addresses from buyers who did not pay are deleted after a day.
- Labels are not bought automatically. Buy them in Shippo.

## Good to know

- Photos are saved as WebP, up to 2000 px on the long side, with location data removed. Keep your originals.
- The home page search looks at name and place. The color tabs use the Color field in the admin form.
- One specimen is featured at a time. If none is ticked, the most recently saved one is shown.
- iPhone HEIC files cannot be read. Export them as JPEG first.
- Videos up to 300 MB and 5 minutes are converted to MP4, at most 1280 px on the long side, with location data removed.
  That happens in the background and can take a few minutes. The converter (ffmpeg) is installed with the site.
- Videos use far more space than photos. Watch the volume's size in Railway.
- Turn on backups for both the volume and the database: photos and videos live in one, specimen details in the other.
- Changing `ADMIN_PASSWORD` or `SESSION_SECRET` signs everyone out. A sign-in lasts 7 days.

## Run it on your computer

Needs Node 22 or newer and Postgres.

    npm install
    cp .env.example .env     # then fill it in
    npm run dev              # http://localhost:3000

Tests need an empty database: `TEST_DATABASE_URL=postgres://... npm test`
