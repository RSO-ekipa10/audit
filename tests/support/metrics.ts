import type { Registry } from "prom-client";

/** One line of the Prometheus text format: `name{label="value",...} number`. */
export interface Sample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

const SAMPLE_LINE = /^([A-Za-z_:][A-Za-z0-9_:]*)(?:\{(.*)\})? (\S+)$/;
const LABEL = /([A-Za-z_][A-Za-z0-9_]*)="((?:[^"\\]|\\.)*)"/g;

/** The samples of a scrape body, comment lines left out. */
export function parseSamples(text: string): Sample[] {
  return text
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => {
      const [, name, labels = "", value] = SAMPLE_LINE.exec(line) ?? [];
      if (name === undefined) throw new Error(`Not a sample line: ${line}`);
      const pairs = [...labels.matchAll(LABEL)].map((pair): [string, string] => [pair[1] ?? "", pair[2] ?? ""]);
      return { name, labels: Object.fromEntries(pairs), value: Number(value) };
    });
}

/** What a scrape would read right now: the samples of the metric `name` that carry all of `labels`. */
export async function scraped(registry: Registry, name: string, labels: Record<string, string> = {}): Promise<Sample[]> {
  const wanted = Object.entries(labels);
  return parseSamples(await registry.metrics()).filter((sample) => sample.name === name && wanted.every(([key, value]) => sample.labels[key] === value));
}

/** The requests counted under all of `labels`, added up over the samples that match. */
export async function requestsCounted(registry: Registry, labels: Record<string, string> = {}): Promise<number> {
  return (await scraped(registry, "http_requests_total", labels)).reduce((sum, sample) => sum + sample.value, 0);
}
