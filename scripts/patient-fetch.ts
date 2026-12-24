import { request } from "http";
import { Readable } from "stream";

/** fetch as a browser has it: Node's own gives up on an answer that takes more than five minutes to begin. */
export const patientFetch = ((input: string, init: RequestInit = {}) =>
	new Promise<Response>((resolve, reject) => {
		const req = request(input, { method: init.method ?? "GET", headers: init.headers as Record<string, string> }, (res) => {
			resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status: res.statusCode }));
		});
		req.on("error", reject);
		if (init.body) req.write(init.body);
		req.end();
	})) as unknown as typeof fetch;
