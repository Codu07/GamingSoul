// Only the Rust integration tests launch this entry point.
import { loadSettings } from "../src/config.ts";
import { runDesktop } from "../src/desktop.ts";
import { startMock } from "../src/mock.ts";

const mock = await startMock();
try {
  await runDesktop(() => {
    const settings = loadSettings();
    for (const profile of Object.values(settings.providers)) profile.baseUrl = mock.url;
    return settings;
  });
} finally {
  mock.close();
}
