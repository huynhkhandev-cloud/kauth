import Provider, { type AdapterPayload, type KoaContextWithOIDC } from 'oidc-provider';

// Confirming an RP-only logout clears Session.state before the redirect is
// returned. Keep the originally validated URI on this request until then.
const returns = new WeakMap<KoaContextWithOIDC, { clientId: string; uri: string; state?: string; accountSwitch: boolean }>();
const accountSwitchStates = new WeakSet<object>();

/** Account switching uses the logout form to end the preceding user's SSO session. */
export function isAccountSwitch(payload: Pick<AdapterPayload, 'state' | 'accountId'>, ctx = Provider.ctx): boolean {
  if (!payload.state) return false;
  if (accountSwitchStates.has(payload.state)) return true;
  if (ctx?.oidc.route !== 'resume' || !payload.accountId) return false;
  const interaction = ctx.oidc.entities.Interaction;
  const nextAccount = interaction?.result?.login?.accountId;
  if (!interaction || !nextAccount || nextAccount === payload.accountId) return false;
  const uri = ctx.oidc.urlFor('resume', { uid: interaction.uid });
  return payload.state.postLogoutRedirectUri === uri && payload.state.clientId === interaction.params.client_id;
}

export function rememberLogoutReturn(session: AdapterPayload, accountSwitch: boolean): void {
  const ctx = Provider.ctx;
  const state = session.state;
  if (!state) return;
  // A later provider save can carry forward the same state (e.g. a form retry).
  // A new RP logout creates a fresh state object even in the same SSO session.
  if (accountSwitch) accountSwitchStates.add(state);
  if (ctx?.oidc.route !== 'end_session_confirm' || ctx.oidc.session) return;
  if (typeof state.clientId === 'string' && typeof state.postLogoutRedirectUri === 'string') {
    returns.set(ctx, {
      clientId: state.clientId, uri: state.postLogoutRedirectUri,
      state: typeof state.state === 'string' ? state.state : undefined,
      accountSwitch,
    });
  }
}

export async function checkLogoutReturn(ctx: KoaContextWithOIDC): Promise<void> {
  if (ctx.oidc?.route !== 'end_session_confirm' || ctx.status !== 303) return;
  const location = ctx.response.get('Location');
  const completed = ctx.oidc.urlFor('end_session_success');
  if (location === completed) return;

  // The provider loaded its client before revoking grants and saving the session.
  // Read the active registration again before returning any client-specific URL.
  const clientId = ctx.oidc.client?.clientId;
  const client = clientId ? await ctx.oidc.provider.Client.find(clientId) : undefined;
  const saved = returns.get(ctx);
  if (saved && client && client.clientId === saved.clientId) {
    const target = new URL(saved.uri);
    if (saved.accountSwitch && location === saved.uri) {
      const uid = target.pathname.split('/').at(-1);
      if (uid && location === ctx.oidc.urlFor('resume', { uid })) return;
    }
    if (client.postLogoutRedirectUriAllowed(saved.uri)) {
      if (saved.state !== undefined) target.searchParams.set('state', saved.state);
      if (location === target.href) return;
    }
  } else if (!saved && client) {
    const local = new URL(completed);
    local.searchParams.set('client_id', client.clientId);
    if (location === local.href) return;
  }
  ctx.redirect(completed);
  ctx.status = 303;
}
