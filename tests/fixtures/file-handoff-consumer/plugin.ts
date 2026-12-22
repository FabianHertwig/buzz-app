import type { AddedToolReply, Context } from "@buzz/author";

// Test-only external consumer: the agents service journey runs it, and the
// author package test type-checks it against generated declarations only.
// Its manifest would declare host.networkOrigins ["https://provider.example"]
// and host.managedFiles. The provider and its job IDs are fake.
const PROVIDER = "https://provider.example";
const MAX_BYTES = 16 * 1024 * 1024;
const JOB = /^[a-z0-9-]{1,64}$/;

export const inject = ["agents", "host"];
export function apply(ctx: Context) {
  ctx.agents.addTool({
    name: "file_handoff_result",
    description:
      "Fetch a provider job's finished file into temporary storage. Nothing is sent: attach it with send's files. Ask again with the same job if the file is lost.",
    inputSchema: {
      type: "object",
      properties: { job: { type: "string" } },
      required: ["job"],
      additionalProperties: false,
    },
    async call(client, _context, args): Promise<AddedToolReply> {
      const job = typeof args.job === "string" ? args.job : "";
      if (!JOB.test(job)) throw new Error("job must be a provider job ID");
      const { requestBytes, saveBytes } = ctx.host;
      if (!requestBytes || !saveBytes)
        throw new Error("This host cannot fetch or save files");
      // Re-asking reads the same job's result; it never starts a new job.
      const response = await requestBytes({
        url: `${PROVIDER}/jobs/${job}/result`,
        maxBytes: MAX_BYTES,
      });
      client.signal?.throwIfAborted();
      if (response.status === 202)
        return JSON.stringify({ job, status: "running" });
      if (response.status !== 200 || !response.body.byteLength)
        throw new Error(`The provider answered ${response.status}`);
      const digest = await crypto.subtle.digest(
        "SHA-256",
        response.body as Uint8Array<ArrayBuffer>,
      );
      const sha256 = Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("");
      const saved = await saveBytes(response.body, { sha256 });
      // Available to attach, not sent: only the agent's own send posts it.
      return JSON.stringify({
        job,
        status: "available",
        file: {
          path: saved.path,
          name: `Report ${job}.pdf`,
          type: response.headers["content-type"] ?? "application/pdf",
        },
        expiresAt: saved.expiresAt,
      });
    },
  });
}
