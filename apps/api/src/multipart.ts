import { ProviderError } from "@loomy/providers";

/** Limit the multipart stream even if the sender omits Content-Length. */
export async function boundedForm(request: Request, max: number, tooLarge: ProviderError) {
  if (!request.body || Number(request.headers.get("content-length")) > max) throw tooLarge;
  let size = 0;
  const bounded = request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.length;
      if (size > max) throw tooLarge;
      controller.enqueue(chunk);
    },
  }));
  return new Response(bounded, {headers:request.headers}).formData()
    .catch(() => {
      if (size > max) throw tooLarge;
      throw new ProviderError(400, "Invalid multipart upload.");
    });
}
