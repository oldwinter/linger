# Day Planner calendar dependencies

The Web Day Planner uses these exact npm packages for local ICS parsing,
timezone resolution, and Temporal arithmetic. Desktop Native distributions
copy the Web `dist` tree, so this file and the package license texts are
available there as well.

| Package                 | Version | License    | Source tag                                                     | License text                                                           | npm package archive                                                     |
| ----------------------- | ------- | ---------- | -------------------------------------------------------------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `ical.js`               | `2.2.1` | MPL-2.0    | <https://github.com/kewisch/ical.js/tree/v2.2.1>               | <https://github.com/kewisch/ical.js/blob/v2.2.1/LICENSE>               | <https://registry.npmjs.org/ical.js/-/ical.js-2.2.1.tgz>                |
| `@js-temporal/polyfill` | `0.5.1` | ISC        | <https://github.com/js-temporal/temporal-polyfill/tree/v0.5.1> | <https://github.com/js-temporal/temporal-polyfill/blob/v0.5.1/LICENSE> | <https://registry.npmjs.org/@js-temporal/polyfill/-/polyfill-0.5.1.tgz> |
| `jsbi`                  | `4.3.2` | Apache-2.0 | <https://github.com/GoogleChromeLabs/jsbi/tree/v4.3.2>         | <https://github.com/GoogleChromeLabs/jsbi/blob/v4.3.2/LICENSE>         | <https://registry.npmjs.org/jsbi/-/jsbi-4.3.2.tgz>                      |

The package `LICENSE` files were taken from the matching npm archives. They
ship beside this file as `ical.js-LICENSE.txt`,
`js-temporal-polyfill-LICENSE.txt`, and `jsbi-LICENSE.txt`.

The source links identify the corresponding upstream tags. The npm archive
links identify the exact registry artifacts used to verify the package
metadata, version, license declaration, and bundled license text.
