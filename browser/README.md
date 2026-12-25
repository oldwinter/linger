# Group Room and table header regression

The captured build is `e60da9bfe2267e1eb00f9765007adb73602e0135` from oldwinter/linger. This isolated harness uses a synthetic message and the in-memory TeamHubTestServer. It blocks external navigation and network API requests.

1. With project dependencies and Playwright Chromium installed, copy the files from this directory into `apps/web/test-results/lx-quote/` in a disposable checkout of that build.
2. From `apps/web`, run `node node_modules/vite/bin/vite.js --host 127.0.0.1 --port 30967 --strictPort`.
3. From `apps/web/test-results/lx-quote`, run `node group.mjs`. The test checks the table gutter color, divider alignment and clearance, stages the second table offline by keyboard in three views, and checks two explicit mock POST bodies. Vite needs loopback access for the existing post-send focus helper.
4. Stop the dedicated Vite process after the test. All Playwright contexts and the browser are closed by the script.
