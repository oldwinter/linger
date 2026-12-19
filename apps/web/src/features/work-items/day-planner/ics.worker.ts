import { importBusy } from "./ics";

self.onmessage = ({
  data,
}: MessageEvent<{ file: File; date: string; zone: string }>) => {
  void data.file
    .text()
    .then((text) => self.postMessage(importBusy(text, data.date, data.zone)))
    .catch(() => self.postMessage(null));
};
