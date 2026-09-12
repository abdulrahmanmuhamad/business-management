function passkeySummary(value: unknown): Record<string, unknown> {
  const passkey = value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
  return {
    id: typeof passkey.id === "string" ? passkey.id : "",
    name: typeof passkey.name === "string" ? passkey.name : null,
    createdAt: passkey.createdAt ?? null
  };
}

function responseWithJson(response: Response, payload: unknown): Response {
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return Response.json(payload, { status: response.status, headers });
}

export async function projectPasskeyResponse(request: Request, response: Response): Promise<Response> {
  if (!response.ok) return response;
  const pathname = new URL(request.url).pathname;
  if (request.method === "GET" && pathname.endsWith("/passkey/list-user-passkeys")) {
    const payload: unknown = await response.json();
    return responseWithJson(response, Array.isArray(payload) ? payload.map(passkeySummary) : []);
  }
  if (request.method === "POST" && pathname.endsWith("/passkey/verify-registration")) {
    return responseWithJson(response, passkeySummary(await response.json()));
  }
  if (request.method === "POST" && pathname.endsWith("/passkey/update-passkey")) {
    const payload: unknown = await response.json();
    const passkey = payload !== null && typeof payload === "object" && "passkey" in payload
      ? payload.passkey : null;
    return responseWithJson(response, { passkey: passkeySummary(passkey) });
  }
  // Delete already returns only { status: true }; authentication ceremony
  // options and assertions must retain their protocol-defined fields.
  return response;
}
