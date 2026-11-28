export const CORS = {};
export function reply(status: number, body: unknown) { return { status, body }; }
export function adminClient() { return (globalThis as any).__admin; }
