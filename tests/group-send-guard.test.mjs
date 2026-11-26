import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isSameIdentity,
  isUserGroupAdmin,
  isGroupAccessDeniedError,
  checkGroupSendPermission,
} from '../group-send-guard.mjs';

const me = {
  id: '5511930089729:40@s.whatsapp.net',
  lid: '252440997834971:40@lid',
};

test('skips closed group (announce=true) when account is a regular member', async () => {
  const socket = {
    user: me,
    groupMetadata: async () => ({
      id: '123@g.us',
      subject: 'Grupo Fechado',
      announce: true,
      participants: [
        { id: '99999999999@s.whatsapp.net', admin: 'superadmin' },
        { id: '5511930089729@s.whatsapp.net', admin: null },
      ],
    }),
  };

  const res = await checkGroupSendPermission({ socket, jid: '123@g.us' });
  assert.equal(res.allowed, false);
  assert.equal(res.code, 'GROUP_CLOSED');
});

test('allows closed group (announce=true) when account is admin via PN or LID', async () => {
  const byPn = await checkGroupSendPermission({
    socket: {
      user: me,
      groupMetadata: async () => ({
        id: '123@g.us',
        announce: true,
        participants: [{ id: '5511930089729@s.whatsapp.net', admin: 'admin' }],
      }),
    },
    jid: '123@g.us',
  });
  assert.equal(byPn.allowed, true);

  const byLid = await checkGroupSendPermission({
    socket: {
      user: me,
      groupMetadata: async () => ({
        id: '123@g.us',
        announce: true,
        participants: [{ id: '252440997834971@lid', admin: 'superadmin' }],
      }),
    },
    jid: '123@g.us',
  });
  assert.equal(byLid.allowed, true);
});

test('allows open group (announce=false) even when cache previously said announce=true', async () => {
  const socket = {
    user: me,
    groupMetadata: async () => ({
      id: '123@g.us',
      announce: false,
      participants: [{ id: '5511930089729@s.whatsapp.net', admin: null }],
    }),
  };

  const res = await checkGroupSendPermission({
    socket,
    jid: '123@g.us',
    cachedGroup: { id: '123@g.us', announce: true },
  });
  assert.equal(res.allowed, true);
});

test('skips community announcement group when not admin', async () => {
  const socket = {
    user: me,
    groupMetadata: async () => ({
      id: '123@g.us',
      announce: false,
      isCommunityAnnounce: true,
      participants: [{ id: '252440997834971@lid', admin: null }],
    }),
  };

  const res = await checkGroupSendPermission({ socket, jid: '123@g.us' });
  assert.equal(res.allowed, false);
  assert.equal(res.code, 'GROUP_CLOSED');
});

test('skips group when WhatsApp returns 403/404 forbidden or not-authorized', async () => {
  const err403 = Object.assign(new Error('forbidden'), { data: 403 });
  const res = await checkGroupSendPermission({
    socket: {
      user: me,
      groupMetadata: async () => { throw err403; },
    },
    jid: '123@g.us',
  });
  assert.equal(res.allowed, false);
  assert.equal(res.code, 'GROUP_FORBIDDEN');
  assert.equal(isGroupAccessDeniedError(err403), true);
});

test('rethrows connection errors so broadcast can wait for reconnect instead of skipping', async () => {
  const connErr = new Error('Connection Closed');
  await assert.rejects(
    checkGroupSendPermission({
      socket: {
        user: me,
        groupMetadata: async () => { throw connErr; },
      },
      jid: '123@g.us',
      isConnectionError: (e) => e.message.includes('Connection Closed'),
    }),
    { message: 'Connection Closed' }
  );
});

test('falls back to cached closed state on transient rate-limit (429), fails open if cached open', async () => {
  const err429 = Object.assign(new Error('rate-overlimit'), { data: 429 });
  const closedCached = await checkGroupSendPermission({
    socket: { user: me, groupMetadata: async () => { throw err429; } },
    jid: '123@g.us',
    cachedGroup: { id: '123@g.us', announce: true },
  });
  assert.equal(closedCached.allowed, false);
  assert.equal(closedCached.code, 'GROUP_CLOSED_CACHED');

  const openCached = await checkGroupSendPermission({
    socket: { user: me, groupMetadata: async () => { throw err429; } },
    jid: '123@g.us',
    cachedGroup: { id: '123@g.us', announce: false },
  });
  assert.equal(openCached.allowed, true);
});

test('always allows non-group direct chats', async () => {
  const res = await checkGroupSendPermission({
    socket: { user: me, groupMetadata: async () => { throw new Error('should not be called'); } },
    jid: '5511999999999@s.whatsapp.net',
  });
  assert.equal(res.allowed, true);
  assert.equal(isSameIdentity('5511930089729:40@s.whatsapp.net', '5511930089729@s.whatsapp.net'), true);
  assert.equal(isUserGroupAdmin({ participants: [] }, me), false);
});
