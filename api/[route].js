import { getApp } from '../lib/deps.js';

const routes = {
  'app-config': 'appConfigRoute',
  'vault-tick': 'vaultTick',
  activity: 'activity',
  'push-subscribe': 'pushSubscribe',
  account: 'account',
  'chat-eligibility': 'chatEligibility',
  'chat-history': 'chatHistory',
  'chat-list': 'chatList',
  'chat-open': 'chatOpen',
  'chat-read': 'chatRead',
  'chat-presence': 'chatPresence',
  'chat-presence-list': 'chatPresenceList',
  'chat-send': 'chatSend',
  'chat-voice': 'chatVoice',
  'chat-image': 'chatImage',
  'chat-video': 'chatVideo',
  'chat-group-create': 'chatGroupCreate',
  'chat-group-info': 'chatGroupInfo',
  'chat-group-leave': 'chatGroupLeave',
  'chat-channel-create': 'chatChannelCreate',
  'chat-channel-info': 'chatChannelInfo',
  'chat-channel-join': 'chatChannelJoin',
  'chat-link-check': 'chatLinkCheck',
  'chat-link-set': 'chatLinkSet',
  'chat-link-resolve': 'chatLinkResolve',
  'chat-link-join': 'chatLinkJoin',
  'chat-group-add': 'chatGroupAdd',
  'chat-group-edit': 'chatGroupEdit',
  'chat-group-photo': 'chatGroupPhoto',
  'chat-channel-followers': 'chatChannelFollowers',
  'chat-member-remove': 'chatMemberRemove',
  'chat-admin-set': 'chatAdminSet',
  'chat-admin-list': 'chatAdminList',
  'chat-channel-edit': 'chatChannelEdit',
  'chat-channel-photo': 'chatChannelPhoto',
  'support-open': 'supportOpen',
  'support-list': 'supportList',
  'support-history': 'supportHistory',
  'support-send': 'supportSend',
  'support-ai': 'supportAi',
  'community-post': 'communityPost',
  'community-delete': 'communityDelete',
  'community-latest': 'communityLatest',
  events: 'events',
  'follow-counts': 'followCounts',
  'follow-list': 'followList',
  'follow-set': 'followSet',
  'link-identity': 'linkIdentity',
  'link-wallet': 'linkWallet',
  'notifications-list': 'notificationsList',
  'notifications-read': 'notificationsRead',
  owner: 'owner',
  admin: 'admin',
  report: 'reportSubmit',
  'profile-get': 'profileGet',
  'profile-save': 'profileSave',
  'profile-search': 'profileSearch',
  settings: 'settings',
  rpc: 'rpcProxy',
  'hl-info': 'hlInfoProxy',
  rewards: 'rewards',
  'evm-config': 'evmConfig',
  'evm-rpc': 'evmRpc',
  'evm-quote': 'evmQuote',
  'evm-market': 'evmMarket',
  candles: 'candles',
  ath: 'ath',
  'lifi-quote': 'lifiQuote',
  'lifi-status': 'lifiStatus',
  'swapkit-quote': 'swapkitQuote',
  'swapkit-status': 'swapkitStatus',
  'bnb-holders': 'bnbHolders',
  'upload-auth': 'uploadAuth',
};

export default async function handler(req, res) {
  try {
    const route = req.query.route;
    const methodName = routes[route];

    if (!methodName) {
      res.statusCode = 404;
      return res.json({ ok: false, error: 'not_found' });
    }

    const app = await getApp();

    if (route === 'owner' && req.method === 'POST') {
      return await app.ownerSweep(req, res);
    }

    const endpoint = app[methodName];

    if (typeof endpoint !== 'function') {
      res.statusCode = 404;
      return res.json({ ok: false, error: 'not_found' });
    }

    return await endpoint(req, res);
  } catch (e) {
    console.error('[api-router]', e && e.message);
    res.statusCode = 500;
    return res.json({ ok: false, error: 'server_error' });
  }
}
