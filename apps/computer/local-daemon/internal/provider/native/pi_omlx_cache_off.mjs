export default function registerOMLXCacheStoreOffExtension(pi) {
  pi.on("before_provider_headers", (event) => {
    if (event?.headers && typeof event.headers === "object") {
      event.headers["X-oMLX-Cache-Store"] = "off";
    }
  });
}
