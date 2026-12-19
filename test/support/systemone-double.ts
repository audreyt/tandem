import { QUESTION_ID } from "../../src/door/decider.ts";

// A local `POST /v1/systemone` server for tests, on an ephemeral port.

export type Reply = (body: Record<string, unknown>) => Response | Promise<Response>;

export interface SystemOneDouble {
  readonly endpoint: string;
  readonly port: number;
  readonly bodies: string[];
  readonly contentTypes: (string | null)[];
  /** The `Host` header and the path plus query of each request. */
  readonly hosts: (string | null)[];
  readonly paths: string[];
  /** Resolves when the next request has arrived. */
  readonly arrived: () => Promise<void>;
}

const servers: { stop: (force: boolean) => void }[] = [];

/** Stops every double started since the last call; call it from afterEach. */
export function stopDoubles(): void {
  for (const server of servers.splice(0)) server.stop(true);
}

export function serveSystemOne(reply: Reply): SystemOneDouble {
  const bodies: string[] = [];
  const contentTypes: (string | null)[] = [];
  const hosts: (string | null)[] = [];
  const paths: string[] = [];
  let notify = (): void => {};
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const text = await request.text();
      bodies.push(text);
      contentTypes.push(request.headers.get("content-type"));
      hosts.push(request.headers.get("host"));
      const url = new URL(request.url);
      paths.push(url.pathname + url.search);
      notify();
      return reply(JSON.parse(text) as Record<string, unknown>);
    },
  });
  servers.push(server);
  const port = server.port ?? 0;
  return {
    endpoint: `http://127.0.0.1:${port}/v1/systemone`,
    port,
    bodies,
    contentTypes,
    hosts,
    paths,
    arrived: () => new Promise<void>((resolve) => (notify = resolve)),
  };
}

/** A System One reply shaped like systemone.py `systemone_answer`, giving
 * `probabilities` to the labels the request sent (0 to any other). */
export function answering(probabilities: Readonly<Record<string, number>>): Reply {
  return (body) => {
    const questions = body["questions"] as Record<string, { criteria: Record<string, string> }>;
    const labels = Object.keys(questions[QUESTION_ID]?.criteria ?? {});
    const probs = Object.fromEntries(labels.map((label) => [label, probabilities[label] ?? 0]));
    const choice = labels.reduce((best, label) => ((probs[label] ?? 0) > (probs[best] ?? 0) ? label : best));
    return Response.json({
      model: "test-model",
      answers: { [QUESTION_ID]: { type: "choice", choice, probabilities: probs, confidence: 0.5 } },
      usage: { input_tokens: 100, output_tokens: 0 },
    });
  };
}

/** A local endpoint whose port was just released, so connecting is refused. */
export function refusedEndpoint(): { readonly endpoint: string; readonly port: number } {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = server.port ?? 0;
  server.stop(true);
  return { endpoint: `http://127.0.0.1:${port}/v1/systemone`, port };
}
