// Pi starts a non-network refresh on registration but does not return its promise.
// Capture it so it cannot supersede the fixture's following network refresh.
export async function registerProvider(t, runtime, provider) {
  const refresh = t.mock.method(runtime, "refresh");
  try {
    runtime.registerNativeProvider(provider);
    await refresh.mock.calls[0].result;
  } finally {
    refresh.mock.restore();
  }
}
