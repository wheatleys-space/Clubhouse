# Setting up The Clubhouse web app

**Database updates:** open `<your Pages address>/setup.html`. Each update has a **Copy** button and a link to the SQL editor.

Everything here works from a phone browser. Do the steps in order.

## 1. Create the Supabase project
1. Go to supabase.com and sign in (GitHub sign-in is easiest).
2. **New project**. Name: `clubhouse`. Region: **Sydney**. Plan: Free.
3. Generate a database password and save it in your password manager. You won't need it day to day.
4. When it's ready, open **Project Settings › API Keys** and copy the **Project URL** and the **anon / publishable** key. These two are safe to share and go in `config.js`.

## 2. Set up the database
1. Open **SQL Editor › New query**.
2. Paste the whole of `supabase/schema.sql` and tap **Run**.
3. Add yourself as owner (one time only). After that, add people in the app: **Settings › Admin › Roles & members › Who can sign in**, or approve them when they tap **Ask to join** on the sign-in screen.
   ```sql
   insert into allowed_users (email, is_owner) values
     ('you@example.com', true),
     ('mate@example.com', false)
   on conflict (email) do nothing;
   ```

## 3. Sign-in emails
0. **Authentication › Sign In / Providers**: turn off **Allow new users to sign up**. People get in by being added to `allowed_users`; the `signin` function creates their account.
1. **Authentication › URL Configuration**: set **Site URL** to the GitHub Pages address and add it under **Redirect URLs**.
2. Set up your own email sender (**Authentication › Emails › SMTP Settings**). Supabase's built-in email only sends a few emails an hour and is for testing. A free Gmail account with an app password works well.
3. **Authentication › Emails › Magic Link**: add `{{ .Token }}` to the message so people get a 6-digit code. The code matters on iPhone: it works inside a home-screen app, where a link would open Safari instead.

## 4. Claude
1. console.anthropic.com › **Settings › Limits**: set a monthly spend limit (for example US$10).
2. **API Keys › Create key**, name it `clubhouse`. Copy it once, straight into the next step. Never paste it anywhere else.
3. Supabase › **Edge Functions › Secrets**: add `ANTHROPIC_API_KEY` with that value. Optional: `CLAUDE_MONTHLY_CAP_USD` (default 5).

## 5. Deploy the `claude` function from GitHub
1. Supabase › your avatar › **Account › Access Tokens** › generate one called `github`.
2. GitHub repo › **Settings › Secrets and variables › Actions** › add `SUPABASE_ACCESS_TOKEN` (that token).
3. **Actions › Deploy Supabase functions › Run workflow**.

## 6. GitHub Pages
1. Repo **Settings › Pages › Source: GitHub Actions**.
2. Every push to `main` publishes the app.

## 7. Move the data across
1. In the **old** app: Settings › Admin › Chat › 📦 Export all data. Once with Test mode off, once with it on.
2. Open `<your Pages address>/import.html`, sign in, choose both files, tap **Load**.
3. Keep the export files private. Don't upload them to GitHub.

## 8. Switch over
- Turn off the old "Clubhouse weather" Claude scheduled task once the new weather job is running (Phase 1 doesn't replace it yet).
- Each person re-links their login to their player once (Settings › Admin links accounts), because login ids change with the move.
- Photos from the old app don't move across; new ones go to Supabase.
