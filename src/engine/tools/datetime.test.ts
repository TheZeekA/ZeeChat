import { datetimeTool } from "./datetime";

test("returns the current local date/time with the timezone name", async () => {
  const out = await datetimeTool.run({}, { settings: {} as never });
  const year = String(new Date().getFullYear());
  expect(out).toContain(year);
  expect(out).toMatch(/Timezone: .+/);
  expect(out).toMatch(/ISO: \d{4}-\d{2}-\d{2}T/);
});
