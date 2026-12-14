// Optional, dormant until PRIVY_APP_SECRET is set in the server environment (never in code, never logged, never returned).
// Used ONLY by "Delete account and wallet": permanently deletes the user's Privy record, which destroys the embedded wallet keys.
export function makePrivyDeleteUser(env) {
  const appId = env.PRIVY_APP_ID || '', key = env.PRIVY_APP_SECRET || '';
  if (!appId || !key) return null;
  return async did => {
    const r = await fetch('https://auth.privy.io/api/v1/users/' + encodeURIComponent(did), {
      method: 'DELETE',
      headers: { 'privy-app-id': appId, authorization: 'Basic ' + Buffer.from(appId + ':' + key).toString('base64') }
    });
    if (!r.ok && r.status !== 404) throw new Error('privy_delete_' + r.status);
    return true;
  };
}
