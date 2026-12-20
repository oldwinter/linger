# Day Planner dependency license audit

Audit date 2026-12-21. The audit used baseline commit
`eb6bc156b1c78da4f85e7b897aba4de3f57f0930` from `origin/main`.

## Package artifacts

Each artifact was obtained with `npm pack` for the pinned package version.
Metadata was checked with `npm view`, and `package/LICENSE` was extracted
directly from the resulting tarball with `tar -xOf`. The package files added by
this change are byte-for-byte copies of those extracted license files.

| Package                 | Version | Declared license | Registry artifact SHA-256                                          | npm integrity                                                                                     | `package/LICENSE` SHA-256                                          |
| ----------------------- | ------- | ---------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `ical.js`               | `2.2.1` | MPL-2.0          | `36482280d62cc50f0adddb0587612cff32b96df18eb9e2071ec9929c2e7b3107` | `sha512-yK/UlPbEs316igb/tjRgbFA8ZV75rCsBJp/hWOatpyaPNlgw0dGDmU+FoicOcwX4xXkeXOkYiOmCqNPFpNPkQg==` | `1f256ecad192880510e84ad60474eab7589218784b9a50bc7ceee34c2b91f1d5` |
| `@js-temporal/polyfill` | `0.5.1` | ISC              | `c99a4da5678a55a33dfd30c977852dfac9bbe7b8bac73999f1858c167be6b3e3` | `sha512-hloP58zRVCRSpgDxmqCWJNlizAlUgJFqG2ypq79DCvyv9tHjRYMDOcPFjzfl/A1/YxDvRCZz8wvZvmapQnKwFQ==` | `ffc4aee7f1279fc0494ff2b27f6829e6b4d16c20aa93aa008c3bd8d8af176387` |
| `jsbi`                  | `4.3.2` | Apache-2.0       | `131d13488f0f400a0770eaca495749cddef34d315f7aeb248fc501f7538b378e` | `sha512-9fqMSQbhJykSeii05nxKl4m6Eqn2P6rOlYiS+C5Dr/HPIU/7yZxu5qzbs40tgaFORiw2Amd0mirjxatXYMkIew==` | `9568a2b155e66ac3e0ba1fd80b52b827b9460e6cf6f233125e7cbca8e206ddc3` |

Registry archive links are recorded in
`third_party/licenses/calendar-planner-dependencies.md`. Upstream source and
license URLs were reachable with HTTP 200 during this audit.

| Package                       | Tagged source                                                  | Tagged license text                                                    |
| ----------------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `ical.js` 2.2.1               | <https://github.com/kewisch/ical.js/tree/v2.2.1>               | <https://github.com/kewisch/ical.js/blob/v2.2.1/LICENSE>               |
| `@js-temporal/polyfill` 0.5.1 | <https://github.com/js-temporal/temporal-polyfill/tree/v0.5.1> | <https://github.com/js-temporal/temporal-polyfill/blob/v0.5.1/LICENSE> |
| `jsbi` 4.3.2                  | <https://github.com/GoogleChromeLabs/jsbi/tree/v4.3.2>         | <https://github.com/GoogleChromeLabs/jsbi/blob/v4.3.2/LICENSE>         |

## Distribution evidence

The direct Web dependencies are declared in `apps/web/package.json`. The
actual ICS worker emitted by the Web build contains `ical.js`,
`@js-temporal/polyfill`, and `jsbi`.

The Web build command was
`pnpm --filter @linger/web run build:assets --skip-precompress`. Its output
included the following paths.

| Web artifact                                                          | Result                                                                                                                               |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `apps/web/dist/NOTICE`                                                | Contains the Day Planner dependency notice                                                                                           |
| `apps/web/dist/calendar-planner-dependencies.md`                      | Contains source and registry archive links                                                                                           |
| `apps/web/dist/third_party/licenses/ical.js-LICENSE.txt`              | Exact match with `ical.js@2.2.1` `package/LICENSE`                                                                                   |
| `apps/web/dist/third_party/licenses/js-temporal-polyfill-LICENSE.txt` | Exact match with `@js-temporal/polyfill@0.5.1` `package/LICENSE`                                                                     |
| `apps/web/dist/third_party/licenses/jsbi-LICENSE.txt`                 | Exact match with `jsbi@4.3.2` `package/LICENSE`                                                                                      |
| `apps/web/dist/assets/ics.worker-CejVUBwI.js`                         | SHA-256 `8afda4e965fcc22d717195caa473258075c78274dae0c188ca69d99c82a4f3ae`, 240399 bytes, contains all three package implementations |

The Desktop Native build was run for `darwin-arm64` with the current workspace
as its source and `offline-full` profile. Its verified runtime manifest has
source commit `eb6bc156b1c78da4f85e7b897aba4de3f57f0930` and layout `directory`.
The resulting `runtime/web/dist` copied the Web `NOTICE`, source manifest, and
all three license files byte-for-byte. Windows and Linux Native runtimes and
signed installer packages were not built in this audit.

## Generated license list finding

The Vite-generated `apps/web/dist/third-party-licenses.md` contains the
`ical.js` section, but it does not contain sections for the worker-only
`@js-temporal/polyfill` and `jsbi` modules. The explicit static files above
close the shipped-notice gap for both Web and Desktop runtime paths. Completing
the generated list itself needs a maintainer-approved change to protected
`apps/web/vite.config.ts`, which was deliberately left untouched.
