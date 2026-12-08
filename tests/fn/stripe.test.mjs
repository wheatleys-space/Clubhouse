// node --experimental-strip-types tests/fn/stripe.test.mjs
import { verifyStripe, sign, passAmount, planOf, formEncode, BILL_FROM } from '../../supabase/functions/_shared/stripe.ts';
let bad = 0; const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) bad++; };
const secret = 'whsec_test', body = '{"type":"checkout.session.completed"}', now = 1_800_000_000_000, t = Math.floor(now / 1000);
const good = `t=${t},v1=${await sign(secret, `${t}.${body}`)}`;
ok(await verifyStripe(good, body, secret, now), 'a correctly signed webhook is accepted');
ok(!(await verifyStripe(good, body + ' ', secret, now)), 'a changed body is rejected');
ok(!(await verifyStripe(good, body, 'whsec_other', now)), 'the wrong secret is rejected');
ok(!(await verifyStripe(good, body, secret, now + 600_000)), 'an old signature is rejected');
ok(!(await verifyStripe('', body, secret, now)) && !(await verifyStripe(good, body, '', now)), 'missing header or secret is rejected');
ok(await verifyStripe(`t=${t},v1=deadbeef,v1=${await sign(secret, `${t}.${body}`)}`, body, secret, now), 'any matching v1 signature counts');
ok(passAmount({}, 4) === 20 && passAmount({}, 20) === 60 && passAmount({ pp: 7.5, cap: 0 }, 20) === 150 && passAmount({ pp: '', cap: '' }, 3) === 15, 'pass price matches the app: per golfer, capped');
ok(planOf('main', null, null) === 'free' && planOf('x', null, { createdTs: BILL_FROM }) === 'paid' && planOf('x', null, { createdTs: 1 }) === 'free' && planOf('main', { plan: 'paid' }, null) === 'paid', 'plan defaults match the app');
ok(formEncode({ a: 1, li: { 0: { p: { n: 'Trip pass: X&Y' } } }, skip: undefined }) === 'a=1&li%5B0%5D%5Bp%5D%5Bn%5D=Trip%20pass%3A%20X%26Y', 'Stripe form encoding nests keys');
console.log(bad ? `${bad} failed` : 'All passed'); process.exit(bad ? 1 : 0);
