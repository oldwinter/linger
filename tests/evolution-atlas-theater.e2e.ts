import { describe } from "@e2e-dev/web";
import { expect } from "e2e";

import zhAtlasVideos from "../apps/web/src/i18n/locales/lingerx/atlas-release-videos.zh-CN.json" with { type: "json" };

import { test } from "./fixtures.ts";
import { MOCK_TENANT_ID } from "./support/mock-teamhub.ts";

// Valid 1,608-byte faststart H.264 MP4 (64x36, 0.2s) for hermetic playback verification.
const TINY_VALID_MP4_BASE64 =
  "AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAMzbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAAMgAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAl10cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAAMgAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAEAAAAAkAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAADIAAAAAAABAAAAAAHVbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAoAAAACABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABgG1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAUBzdGJsAAAAwHN0c2QAAAAAAAAAAQAAALBhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAEAAJABIAAAASAAAAAAAAAABFUxhdmM2My4yNC4xMDAgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAANmF2Y0MBZAAK/+EAGWdkAAqs2UR/nwEQAAADABAAAAMBQPEiWWABAAZo6+PLIsD9+PgAAAAAEHBhc3AAAAABAAAAAQAAABRidHJ0AAAAAAAAc8gAAAAAAAAAGHN0dHMAAAAAAAAAAQAAAAIAAAQAAAAAFHN0c3MAAAAAAAAAAQAAAAEAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAIAAAABAAAAHHN0c3oAAAAAAAAAAAAAAAIAAALXAAAADgAAABRzdGNvAAAAAAAAAAEAAANjAAAAYnVkdGEAAABabWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAtaWxzdAAAACWpdG9vAAAAHWRhdGEAAAABAAAAAExhdmY2My4xNi4xMDAAAAAIZnJlZQAAAu1tZGF0AAACrgYF//+q3EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDE2NSByMzIyMiBiMzU2MDVhIC0gSC4yNjQvTVBFRy00IEFWQyBjb2RlYyAtIENvcHlsZWZ0IDIwMDMtMjAyNSAtIGh0dHA6Ly93d3cudmlkZW9sYW4ub3JnL3gyNjQuaHRtbCAtIG9wdGlvbnM6IGNhYmFjPTEgcmVmPTMgZGVibG9jaz0xOjA6MCBhbmFseXNlPTB4MzoweDExMyBtZT1oZXggc3VibWU9NyBwc3k9MSBwc3lfcmQ9MS4wMDowLjAwIG1peGVkX3JlZj0xIG1lX3JhbmdlPTE2IGNocm9tYV9tZT0xIHRyZWxsaXM9MSA4eDhkY3Q9MSBjcW09MCBkZWFkem9uZT0yMSwxMSBmYXN0X3Bza2lwPTEgY2hyb21hX3FwX29mZnNldD0tMiB0aHJlYWRzPTEgbG9va2FoZWFkX3RocmVhZHM9MSBzbGljZWRfdGhyZWFkcz0wIG5yPTAgZGVjaW1hdGU9MSBpbnRlcmxhY2VkPTAgYmx1cmF5X2NvbXBhdD0wIGNvbnN0cmFpbmVkX2ludHJhPTAgYmZyYW1lcz0zIGJfcHlyYW1pZD0yIGJfYWRhcHQ9MSBiX2JpYXM9MCBkaXJlY3Q9MSB3ZWlnaHRiPTEgb3Blbl9nb3A9MCB3ZWlnaHRwPTIga2V5aW50PTI1MCBrZXlpbnRfbWluPTEwIHNjZW5lY3V0PTQwIGludHJhX3JlZnJlc2g9MCByY19sb29rYWhlYWQ9NDAgcmM9Y3JmIG1idHJlZT0xIGNyZj0yMy4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02OSBxcHN0ZXA9NCBpcF9yYXRpbz0xLjQwIGFxPTE6MS4wMACAAAAAIWWIhAA7//7jq/gU2MhccH9YlNGNPzxSPTYUNLTnUBLO5wAAAApBmiFsQ3/+p+5A";

const TINY_VALID_MP4 = Uint8Array.from(
  Buffer.from(TINY_VALID_MP4_BASE64, "base64"),
);

interface TheaterHitCheck {
  found: boolean;
  hitOk: boolean;
  hitTag?: string;
  inStage: boolean;
  inViewport: boolean;
  rect?: {
    bottom: number;
    height: number;
    width: number;
    x: number;
    y: number;
  };
}

async function checkTheaterElementVisibleAndHittable(
  browser: {
    evaluate: <T, A = undefined>(fn: (arg: A) => T, arg?: A) => Promise<T>;
  },
  selector: string,
): Promise<TheaterHitCheck> {
  return browser.evaluate((sel: string) => {
    const el = document.querySelector<HTMLElement>(sel);
    const stage = document.querySelector<HTMLElement>(
      '[data-testid="theater-stage"]',
    );
    if (!el)
      return { found: false, hitOk: false, inStage: false, inViewport: false };
    const r = el.getBoundingClientRect();
    const sr = stage ? stage.getBoundingClientRect() : null;
    const cx = Math.round(r.left + r.width / 2);
    const cy = Math.round(r.top + r.height / 2);
    const inViewport =
      r.width > 0 &&
      r.height > 0 &&
      r.left >= 0 &&
      r.top >= 0 &&
      r.right <= window.innerWidth &&
      r.bottom <= window.innerHeight;
    const inStage = Boolean(
      sr &&
      r.width > 0 &&
      r.height > 0 &&
      r.left >= sr.left - 1 &&
      r.top >= sr.top - 1 &&
      r.right <= sr.right + 1 &&
      r.bottom <= sr.bottom + 1,
    );
    const hit =
      cx >= 0 && cy >= 0 && cx < window.innerWidth && cy < window.innerHeight
        ? document.elementFromPoint(cx, cy)
        : null;
    const hitOk = Boolean(hit && (el === hit || el.contains(hit)));
    return {
      found: true,
      hitOk,
      hitTag: hit
        ? `${hit.tagName}:${hit.getAttribute("data-testid") ?? ""}`
        : undefined,
      inStage,
      inViewport,
      rect: {
        bottom: Math.round(r.bottom),
        height: Math.round(r.height),
        width: Math.round(r.width),
        x: Math.round(r.left),
        y: Math.round(r.top),
      },
    };
  }, selector);
}

function buildDaemonStatusPayload(v013Status: "ready" | "upcoming") {
  const versions: Record<
    string,
    {
      poster_cached: boolean;
      poster_size_bytes: number;
      status: "ready" | "upcoming";
      video_cached: boolean;
      video_size_bytes: number;
    }
  > = {};
  for (let minor = 1; minor <= 12; minor += 1) {
    versions[`v0.${minor}.0`] = {
      poster_cached: false,
      poster_size_bytes: 0,
      status: "ready",
      video_cached: minor === 12,
      video_size_bytes: minor === 12 ? TINY_VALID_MP4.byteLength : 0,
    };
  }
  versions["v0.13.0"] = {
    poster_cached: false,
    poster_size_bytes: 0,
    status: v013Status,
    video_cached: false,
    video_size_bytes: 0,
  };
  return {
    air_gapped: false,
    base_url_configured: true,
    base_url_host: "pub-3a45a933375047509bf4fa4db1ff1112.r2.dev",
    cache_dir_bytes: TINY_VALID_MP4.byteLength,
    ok: true,
    versions,
  };
}

describe(
  "Evolution Atlas release theater responsive layout and legacy daemon compatibility",
  { tags: ["evolution-atlas", "video"] },
  () => {
    test("keeps blocked-media diagnostics and Retry hittable across 732x960 and 375x812 viewports in en and zh-CN and recovers on retry", async ({
      app,
      browser,
      screen,
    }) => {
      let blockMedia = true;
      await browser.route("**/*.r2.dev/**", async (route) => {
        if (blockMedia) {
          await route.abort();
          return;
        }
        const url = route.request.url;
        if (url.endsWith(".mp4")) {
          await route.fulfill({
            body: TINY_VALID_MP4,
            contentType: "video/mp4",
            headers: {
              "accept-ranges": "bytes",
              "access-control-allow-origin": "*",
            },
            status: 200,
          });
          return;
        }
        await route.fulfill({ body: "", status: 204 });
      });

      const cases: ReadonlyArray<{
        height: number;
        lang: "en" | "zh-CN";
        width: number;
      }> = [
        { height: 960, lang: "en", width: 732 },
        { height: 960, lang: "zh-CN", width: 732 },
        { height: 812, lang: "en", width: 375 },
        { height: 812, lang: "zh-CN", width: 375 },
      ];

      for (const scenario of cases) {
        blockMedia = true;
        await browser.setViewport({
          height: scenario.height,
          width: scenario.width,
        });
        await app.open(`/t/${MOCK_TENANT_ID}/evolution`);
        await browser.evaluate((language: string) => {
          window.localStorage.setItem("linger.language", language);
        }, scenario.lang);
        await app.open(`/t/${MOCK_TENANT_ID}/evolution`);
        await expect(
          screen.getByTestId("evolution-genesis-strip"),
        ).toBeVisible();

        // Open v0.13.0 theater directly via the Genesis Spine play badge
        await browser.evaluate(() => {
          const badge = document.querySelector<SVGElement>(
            '[data-testid="evolution-spine-video-badge-v0.13.0"]',
          );
          badge?.dispatchEvent(
            new MouseEvent("click", { bubbles: true, cancelable: true }),
          );
        });

        await expect(screen.getByTestId("theater-fallback-card")).toBeVisible();
        await expect(
          screen.getByTestId("theater-diagnostic-banner"),
        ).toBeVisible();
        await expect(screen.getByTestId("theater-retry-button")).toBeVisible();

        if (scenario.lang === "zh-CN") {
          await expect(screen.getByTestId("theater-retry-button")).toHaveText(
            zhAtlasVideos.evolutionAtlasVideos.theaterRetry,
          );
        }

        const bannerCheck = await checkTheaterElementVisibleAndHittable(
          browser,
          '[data-testid="theater-diagnostic-banner"]',
        );
        const retryCheck = await checkTheaterElementVisibleAndHittable(
          browser,
          '[data-testid="theater-retry-button"]',
        );

        expect(
          bannerCheck.inViewport && bannerCheck.inStage,
          `diagnostic banner clipped at ${scenario.width}x${scenario.height} (${scenario.lang}): ${JSON.stringify(bannerCheck)}`,
        ).toBe(true);
        expect(
          retryCheck.inViewport && retryCheck.inStage && retryCheck.hitOk,
          `retry button clipped or blocked at ${scenario.width}x${scenario.height} (${scenario.lang}): ${JSON.stringify(retryCheck)}`,
        ).toBe(true);

        // On mobile (375px), expanding the full summary must keep diagnostic banner & Retry hittable
        if (scenario.width < 640) {
          const toggle = screen.getByTestId("theater-summary-toggle");
          await expect(toggle).toBeVisible();
          await toggle.tap();
          const retryAfterExpand = await checkTheaterElementVisibleAndHittable(
            browser,
            '[data-testid="theater-retry-button"]',
          );
          expect(
            retryAfterExpand.inViewport &&
              retryAfterExpand.inStage &&
              retryAfterExpand.hitOk,
            `retry button clipped after expanding summary at ${scenario.width}x${scenario.height} (${scenario.lang}): ${JSON.stringify(retryAfterExpand)}`,
          ).toBe(true);
        }

        // Unblock media and click Retry -> recovers cleanly to normal <video> playback
        blockMedia = false;
        await screen.getByTestId("theater-retry-button").tap();
        await expect(screen.getByTestId("theater-video-element")).toBeVisible();
        await expect(screen.getByTestId("theater-fallback-card")).toBeHidden();

        // Close theater before next scenario
        await screen.getByTestId("theater-close-button").tap();
        await expect(screen.getByTestId("atlas-release-theater")).toBeHidden();
      }
    });

    test("degrades gracefully on legacy 7fef0763 daemon manifest without bypassing gateway while preserving normal desktop playback", async ({
      app,
      browser,
      screen,
    }) => {
      const daemonOrigin = "http://127.0.0.1:49763";
      let daemonV013Status: "ready" | "upcoming" = "upcoming";
      let statusBehavior:
        | "ok"
        | "fail_once_then_ok"
        | "hang"
        | "hold_first_cached_then_clear"
        | "hold_first_then_503_on_hit"
        | "replay_hold_second_then_503" = "ok";
      let statusCalls = 0;
      let mediaCacheHeader: "hit" | "miss" = "hit";
      let cacheClearedInPhase5 = false;
      const releaseHungStatuses: Array<() => void> = [];
      const flushHungStatuses = () => {
        while (releaseHungStatuses.length > 0) {
          releaseHungStatuses.pop()?.();
        }
      };
      const externalR2Requests: string[] = [];
      const daemonV013MediaRequests: string[] = [];

      await browser.setViewport({ height: 900, width: 1440 });
      await browser.addInitScript((baseUrl: string) => {
        try {
          window.localStorage.setItem("linger.language", "en");
        } catch {
          // Ignore opaque about:blank origins before navigation.
        }
        (
          window as unknown as {
            lingerDesktop?: {
              atlasVideos?: {
                getBridge: () => Promise<{
                  airGapped: boolean;
                  baseUrl: string;
                  token: string;
                }>;
              };
            };
          }
        ).lingerDesktop = {
          atlasVideos: {
            getBridge: async () => ({
              airGapped: false,
              baseUrl,
              token: "legacy-e2e-token",
            }),
          },
        };
      }, daemonOrigin);

      await browser.route("**/*.r2.dev/**", async (route) => {
        externalR2Requests.push(route.request.url);
        await route.abort();
      });

      const fulfillMp4 = async (
        route: Parameters<Parameters<typeof browser.route>[1]>[0],
      ) => {
        const range = route.request.headers.range ?? "";
        const cacheHeaders = {
          "accept-ranges": "bytes",
          "access-control-allow-origin": "*",
          "access-control-expose-headers":
            "Accept-Ranges, Content-Length, Content-Range, Content-Type, X-Atlas-Video-Cache",
          "x-atlas-video-cache": mediaCacheHeader,
        };
        if (range === "bytes=0-0") {
          await route.fulfill({
            body: TINY_VALID_MP4.subarray(0, 1),
            contentType: "video/mp4",
            headers: {
              ...cacheHeaders,
              "content-range": `bytes 0-0/${TINY_VALID_MP4.byteLength}`,
            },
            status: 206,
          });
          return;
        }
        if (range.startsWith("bytes=")) {
          await route.fulfill({
            body: TINY_VALID_MP4,
            contentType: "video/mp4",
            headers: {
              ...cacheHeaders,
              "content-range": `bytes 0-${TINY_VALID_MP4.byteLength - 1}/${TINY_VALID_MP4.byteLength}`,
            },
            status: 206,
          });
          return;
        }
        await route.fulfill({
          body: TINY_VALID_MP4,
          contentType: "video/mp4",
          headers: cacheHeaders,
          status: 200,
        });
      };

      await browser.route(
        `${daemonOrigin}/v0/atlas-videos/**`,
        async (route) => {
          const url = route.request.url;
          if (url.endsWith("/v0/atlas-videos/status")) {
            statusCalls += 1;
            if (statusBehavior === "hang") {
              // Hold the request open until flushed so only the client's 3s timeout bounds it.
              await new Promise<void>((resolve) => {
                releaseHungStatuses.push(resolve);
              });
              await route.abort().catch(() => undefined);
              return;
            }
            if (
              statusBehavior === "hold_first_cached_then_clear" &&
              statusCalls === 1
            ) {
              // Hold initial pre-cached snapshot until after clear-cache settles (<3s)
              await new Promise<void>((resolve) => {
                releaseHungStatuses.push(resolve);
              });
              const staleCached = buildDaemonStatusPayload("ready");
              staleCached.versions["v0.13.0"]!.video_cached = true;
              staleCached.versions["v0.13.0"]!.video_size_bytes = 7_426_789;
              staleCached.cache_dir_bytes = 12_678_076;
              await route
                .fulfill({
                  headers: { "access-control-allow-origin": "*" },
                  json: staleCached,
                  status: 200,
                })
                .catch(() => undefined);
              return;
            }
            if (statusBehavior === "hold_first_cached_then_clear") {
              const payload = buildDaemonStatusPayload("ready");
              if (cacheClearedInPhase5) {
                payload.versions["v0.12.0"]!.video_cached = false;
                payload.versions["v0.12.0"]!.video_size_bytes = 0;
                payload.versions["v0.13.0"]!.video_cached = false;
                payload.versions["v0.13.0"]!.video_size_bytes = 0;
                payload.cache_dir_bytes = 0;
              } else {
                payload.versions["v0.13.0"]!.video_cached = true;
                payload.versions["v0.13.0"]!.video_size_bytes = 7_426_789;
                payload.cache_dir_bytes = 12_678_076;
              }
              await route.fulfill({
                headers: { "access-control-allow-origin": "*" },
                json: payload,
                status: 200,
              });
              return;
            }
            if (statusBehavior === "hold_first_then_503_on_hit") {
              if (statusCalls === 1) {
                await new Promise<void>((resolve) => {
                  releaseHungStatuses.push(resolve);
                });
                const legacyCached = buildDaemonStatusPayload("upcoming");
                legacyCached.air_gapped = true;
                await route
                  .fulfill({
                    headers: { "access-control-allow-origin": "*" },
                    json: legacyCached,
                    status: 200,
                  })
                  .catch(() => undefined);
                return;
              }
              await route.fulfill({
                headers: { "access-control-allow-origin": "*" },
                json: { ok: false },
                status: 503,
              });
              return;
            }
            if (statusBehavior === "replay_hold_second_then_503") {
              if (statusCalls === 1) {
                const emptyLegacy = buildDaemonStatusPayload("upcoming");
                emptyLegacy.versions["v0.12.0"]!.video_cached = false;
                emptyLegacy.versions["v0.12.0"]!.video_size_bytes = 0;
                emptyLegacy.cache_dir_bytes = 0;
                await route.fulfill({
                  headers: { "access-control-allow-origin": "*" },
                  json: emptyLegacy,
                  status: 200,
                });
                return;
              }
              if (statusCalls === 2) {
                await new Promise<void>((resolve) => {
                  releaseHungStatuses.push(resolve);
                });
                await route
                  .fulfill({
                    headers: { "access-control-allow-origin": "*" },
                    json: buildDaemonStatusPayload("upcoming"),
                    status: 200,
                  })
                  .catch(() => undefined);
                return;
              }
              await route.fulfill({
                headers: { "access-control-allow-origin": "*" },
                json: { ok: false },
                status: 503,
              });
              return;
            }
            if (statusBehavior === "fail_once_then_ok" && statusCalls === 1) {
              await route.fulfill({
                headers: { "access-control-allow-origin": "*" },
                json: { ok: false },
                status: 503,
              });
              return;
            }
            await route.fulfill({
              headers: { "access-control-allow-origin": "*" },
              json: buildDaemonStatusPayload(daemonV013Status),
              status: 200,
            });
            return;
          }
          if (url.includes("/v0/atlas-videos/media/v0.13.0/video")) {
            daemonV013MediaRequests.push(url);
            if (daemonV013Status === "upcoming") {
              await route.fulfill({
                headers: { "access-control-allow-origin": "*" },
                json: {
                  code: "atlas_video_unavailable",
                  message: "Release video for this version is not ready yet.",
                  ok: false,
                },
                status: 404,
              });
              return;
            }
            await fulfillMp4(route);
            return;
          }
          if (
            url.includes("/v0/atlas-videos/cache") &&
            route.request.method === "DELETE"
          ) {
            cacheClearedInPhase5 = true;
            await route.fulfill({
              headers: { "access-control-allow-origin": "*" },
              json: {
                cache_dir_bytes: 0,
                freed_bytes: 12_678_076,
                ok: true,
                removed_files: 2,
              },
              status: 200,
            });
            return;
          }
          if (url.includes("/v0/atlas-videos/media/v0.12.0/video")) {
            await fulfillMp4(route);
            return;
          }
          await route.fulfill({ status: 404 });
        },
      );

      // 1. Legacy 7fef0763 daemon: v0.13.0 shows update-required across spine & inspector; v0.12.0 plays cleanly without advancing to v0.13.0
      await app.open(`/t/${MOCK_TENANT_ID}/evolution`);
      await expect(
        screen.getByTestId("evolution-spine-video-update-required-v0.13.0"),
      ).toBeVisible();
      await expect(
        screen.getByTestId("evolution-spine-video-badge-v0.13.0"),
      ).toBeHidden();
      await expect(
        screen.getByTestId("evolution-spine-video-badge-v0.12.0"),
      ).toBeVisible();

      // Open v0.13.0 inspector card -> shows update required, NO watch button
      await browser.evaluate(() => {
        const node = document.querySelector<HTMLButtonElement>(
          '[data-testid="atlas-node-multimodal-hub-hardware-fit-v013"]',
        );
        node?.click();
      });
      await expect(
        screen.getByTestId("evolution-inspector-update-required-badge"),
      ).toBeVisible();
      await expect(
        screen.getByTestId("evolution-inspector-watch-film"),
      ).toBeHidden();

      // Open v0.12.0 theater -> plays via daemon, episode strip omits v0.13.0, ArrowRight stays on v0.12.0
      await browser.evaluate(() => {
        const badge = document.querySelector<SVGElement>(
          '[data-testid="evolution-spine-video-badge-v0.12.0"]',
        );
        badge?.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true }),
        );
      });
      await expect(screen.getByTestId("theater-video-element")).toBeVisible();
      await expect(screen.getByTestId("theater-episode-v0.12.0")).toBeVisible();
      await expect(screen.getByTestId("theater-episode-v0.13.0")).toBeHidden();
      await browser.evaluate(() => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowRight" }),
        );
      });
      const activeVersionAfterArrow = await browser.evaluate(() =>
        document
          .querySelector('[data-testid="atlas-release-theater"]')
          ?.getAttribute("data-version"),
      );
      expect(activeVersionAfterArrow).toBe("v0.12.0");
      expect(daemonV013MediaRequests).toEqual([]);
      expect(externalR2Requests).toEqual([]);

      await screen.getByTestId("theater-close-button").tap();

      // 2. Initial /status failure -> click v0.13.0 -> 404 recheck marks v0.13.0 upcoming -> ArrowLeft steps back to playable v0.12.0
      statusBehavior = "fail_once_then_ok";
      statusCalls = 0;
      await app.open(`/t/${MOCK_TENANT_ID}/evolution`);
      await expect(
        screen.getByTestId("evolution-spine-video-badge-v0.13.0"),
      ).toBeVisible();
      await browser.evaluate(() => {
        const badge = document.querySelector<SVGElement>(
          '[data-testid="evolution-spine-video-badge-v0.13.0"]',
        );
        badge?.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true }),
        );
      });
      await expect(screen.getByTestId("theater-fallback-card")).toBeVisible();
      await expect(screen.getByTestId("theater-episode-v0.13.0")).toBeHidden();
      await browser.evaluate(() => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowLeft" }),
        );
      });
      await expect(screen.getByTestId("theater-video-element")).toBeVisible();
      const steppedVersion = await browser.evaluate(() =>
        document
          .querySelector('[data-testid="atlas-release-theater"]')
          ?.getAttribute("data-version"),
      );
      expect(steppedVersion).toBe("v0.12.0");
      expect(externalR2Requests).toEqual([]);

      // 3. Hung initial & 404-recheck /status: cached v0.12.0 still plays immediately (incl. close/reopen), and v0.13.0 404 recheck degrades boundedly after 3s timeout
      statusBehavior = "hang";
      statusCalls = 0;
      await app.open(`/t/${MOCK_TENANT_ID}/evolution`);
      await expect(
        screen.getByTestId("evolution-spine-video-badge-v0.12.0"),
      ).toBeVisible();
      await browser.evaluate(() => {
        const badge = document.querySelector<SVGElement>(
          '[data-testid="evolution-spine-video-badge-v0.12.0"]',
        );
        badge?.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true }),
        );
      });
      await expect(screen.getByTestId("theater-video-element")).toBeVisible();
      await screen.getByTestId("theater-close-button").tap();
      await browser.evaluate(() => {
        const badge = document.querySelector<SVGElement>(
          '[data-testid="evolution-spine-video-badge-v0.13.0"]',
        );
        badge?.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true }),
        );
      });
      // Built-in 3s timeout bounds the hung 404 status recheck to `unavailable`
      await expect(screen.getByTestId("theater-fallback-card")).toBeVisible();
      const boundedMode = await browser.evaluate(() =>
        document
          .querySelector('[data-testid="theater-fallback-card"]')
          ?.getAttribute("data-fallback-mode"),
      );
      expect(boundedMode).toBe("unavailable");
      expect(externalR2Requests).toEqual([]);

      // 4. Normal updated daemon (v0.13.0 ready): spine badge unlocks and v0.13.0 plays cleanly at 1440x900
      flushHungStatuses();
      statusBehavior = "ok";
      daemonV013Status = "ready";
      await app.open(`/t/${MOCK_TENANT_ID}/evolution`);
      await expect(
        screen.getByTestId("evolution-spine-video-badge-v0.13.0"),
      ).toBeVisible();
      await browser.evaluate(() => {
        const badge = document.querySelector<SVGElement>(
          '[data-testid="evolution-spine-video-badge-v0.13.0"]',
        );
        badge?.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true }),
        );
      });
      await expect(screen.getByTestId("theater-video-element")).toBeVisible();
      const videoCheck = await checkTheaterElementVisibleAndHittable(
        browser,
        '[data-testid="theater-video-element"]',
      );
      expect(
        videoCheck.inViewport && videoCheck.inStage,
        `expected video inside stage and viewport: ${JSON.stringify(videoCheck)}`,
      ).toBe(true);
      expect(externalR2Requests).toEqual([]);

      // 5. Out-of-order delayed initial cached /status arriving after Clear local cache must NOT revert cleared state
      statusBehavior = "hold_first_cached_then_clear";
      statusCalls = 0;
      cacheClearedInPhase5 = false;
      await app.open(`/t/${MOCK_TENANT_ID}/evolution`);
      await expect(
        screen.getByTestId("evolution-spine-video-badge-v0.13.0"),
      ).toBeVisible();
      await browser.evaluate(() => {
        const badge = document.querySelector<SVGElement>(
          '[data-testid="evolution-spine-video-badge-v0.13.0"]',
        );
        badge?.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true }),
        );
      });
      await expect(screen.getByTestId("theater-video-element")).toBeVisible();
      await expect(screen.getByTestId("theater-clear-cache")).toBeVisible();
      await screen.getByTestId("theater-clear-cache").tap();
      await screen.getByTestId("theater-clear-cache").tap();
      await expect(
        screen.getByTestId("theater-cache-cleared-notice"),
      ).toBeVisible();
      await expect(screen.getByTestId("theater-clear-cache")).toBeHidden();

      // Release stale initial cached snapshot before timeout and confirm UI stays uncached (0 B)
      flushHungStatuses();
      await new Promise((resolve) => setTimeout(resolve, 150));
      const postStaleState = await browser.evaluate(() => ({
        clearBtnVisible: Boolean(
          document.querySelector('[data-testid="theater-clear-cache"]'),
        ),
        v13Cached: document
          .querySelector('[data-testid="theater-episode-v0.13.0"]')
          ?.getAttribute("data-cached"),
      }));
      expect(postStaleState).toEqual({
        clearBtnVisible: false,
        v13Cached: "false",
      });
      expect(externalR2Requests).toEqual([]);

      // 6. Air-Gapped pre-cached v0.12 + legacy v0.13 upcoming: hold #1, play v0.12 hit, #2 returns 503, release #1 -> cached & legacy manifest preserved!
      statusBehavior = "hold_first_then_503_on_hit";
      statusCalls = 0;
      mediaCacheHeader = "hit";
      await app.open(`/t/${MOCK_TENANT_ID}/evolution`);
      await expect(
        screen.getByTestId("evolution-spine-video-badge-v0.12.0"),
      ).toBeVisible();
      await browser.evaluate(() => {
        const badge = document.querySelector<SVGElement>(
          '[data-testid="evolution-spine-video-badge-v0.12.0"]',
        );
        badge?.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true }),
        );
      });
      await expect(screen.getByTestId("theater-video-element")).toBeVisible();
      await new Promise((resolve) => setTimeout(resolve, 100));
      flushHungStatuses();
      await expect(screen.getByTestId("theater-clear-cache")).toBeVisible();
      await expect(screen.getByTestId("theater-episode-v0.13.0")).toBeHidden();
      const phase6State = await browser.evaluate(() => ({
        v12Cached: document
          .querySelector('[data-testid="theater-episode-v0.12.0"]')
          ?.getAttribute("data-cached"),
      }));
      expect(phase6State).toEqual({ v12Cached: "true" });
      expect(externalR2Requests).toEqual([]);

      // 7. Initial empty + legacy v0.13 upcoming: play v0.12 miss (hold #2), close & replay hit (#3 fails 503), release #2 -> cached & legacy manifest preserved!
      statusBehavior = "replay_hold_second_then_503";
      statusCalls = 0;
      mediaCacheHeader = "miss";
      await app.open(`/t/${MOCK_TENANT_ID}/evolution`);
      await expect(
        screen.getByTestId("evolution-spine-video-badge-v0.12.0"),
      ).toBeVisible();
      await browser.evaluate(() => {
        const badge = document.querySelector<SVGElement>(
          '[data-testid="evolution-spine-video-badge-v0.12.0"]',
        );
        badge?.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true }),
        );
      });
      await expect(screen.getByTestId("theater-video-element")).toBeVisible();
      await new Promise((resolve) => setTimeout(resolve, 100));
      mediaCacheHeader = "hit";
      await screen.getByTestId("theater-close-button").tap();
      await browser.evaluate(() => {
        const badge = document.querySelector<SVGElement>(
          '[data-testid="evolution-spine-video-badge-v0.12.0"]',
        );
        badge?.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true }),
        );
      });
      await expect(screen.getByTestId("theater-video-element")).toBeVisible();
      await new Promise((resolve) => setTimeout(resolve, 100));
      flushHungStatuses();
      await expect(screen.getByTestId("theater-clear-cache")).toBeVisible();
      await expect(screen.getByTestId("theater-episode-v0.13.0")).toBeHidden();
      const phase7State = await browser.evaluate(() => ({
        v12Cached: document
          .querySelector('[data-testid="theater-episode-v0.12.0"]')
          ?.getAttribute("data-cached"),
      }));
      expect(phase7State).toEqual({ v12Cached: "true" });
      expect(externalR2Requests).toEqual([]);
    });
  },
);
