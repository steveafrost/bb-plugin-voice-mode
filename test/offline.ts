// Network access is opt-in only via individual test doubles. A missing mock
// must never open a real websocket or request a paid model catalog.
const offline = () => { throw new Error("Unexpected network access in Voice Mode test"); };
globalThis.fetch = offline;
globalThis.WebSocket = class { constructor() { offline(); } } as unknown as typeof WebSocket;
