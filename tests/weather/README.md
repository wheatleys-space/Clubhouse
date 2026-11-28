# Weather job test

Runs `supabase/functions/weather` against an in-memory database and a fake Open-Meteo,
with a Canberra trip whose first round tees off in 90 minutes.

```sh
mkdir -p /tmp/wx/fns/weather && cd /tmp/wx
npm i esbuild@0.24.0 @anthropic-ai/sdk@1.14.0 @supabase/supabase-js@2.118.0
sed -e 's#"../_shared/server.ts"#"../../mock-server.ts"#; s#"../_shared/claude.ts"#"../../mock-claude.ts"#' \
  <repo>/supabase/functions/weather/index.ts > fns/weather/index.ts
cp <repo>/tests/weather/mock-*.ts <repo>/tests/weather/run.mjs .
npx esbuild fns/weather/index.ts --bundle --platform=node --format=esm --outfile=weather.mjs
node run.mjs
```
