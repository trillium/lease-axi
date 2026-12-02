// Vitest global test setup

// Tests are synthetic and isolated: a LEASE_AXI_* variable inherited from the
// developer's shell (for example LEASE_AXI_SERVER pointing at a live
// authority) must never reach a test, or a spawned CLI it starts.
for (const key of Object.keys(process.env)) {
  if (key.startsWith("LEASE_AXI_")) delete process.env[key];
}
