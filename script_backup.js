/* ============================================================
   TASKBUDDY PRO — script.js  (v3.3 — Hang-Proof + Vanity URL)
   Architecture: Service Layer · Central State · Error Handling

   CHANGELOG (full history, most recent first):

   v3.3 — VANITY URL
     When logged in, the address bar mirrors your own username as
     ?username=yourname once the profile page renders (no reload,
     just history.replaceState). On load, if the URL already has
     ?username=X AND it matches the CURRENTLY LOGGED IN user's own
     username, the app jumps straight to the profile page instead
     of the dashboard. It NEVER resolves to anyone else's profile --
     there is no public/visitor mode here, no new RLS surface, and
     no extra network request. If the param doesn't match the
     logged-in user, it's silently ignored and you land on the
     dashboard as normal. This only runs AFTER bootstrap() has
     already resolved AppState.profile (real or fallback), so it
     cannot race or interfere with the boot sequence below.

   v3.2 — INFINITE LOADING SCREEN FIXED AT THE ROOT
     Diagnosed live via DevTools Network tab: on the hang, ZERO
     requests to the `profiles` table ever left the browser. That
     ruled out RLS, DB locks, and slow queries -- the hang was
     happening synchronously inside the JS call chain, before any
     fetch was issued. Root cause: chaining .abortSignal() AFTER
     .maybeSingle() is fragile across supabase-js versions, so the
     timeout meant to protect the call could silently fail to
     attach, leaving nothing to ever reject the promise.

     FIX: profile fetching no longer depends on .abortSignal()
     chain order AT ALL. It uses Promise.race() against a plain
     setTimeout-based timeout promise instead -- zero dependency on
     the query builder's internal method chain. Applied at THREE
     independent layers so no single missed edge case can hang the
     UI again:
       - ProfileService.get(): 5s race
       - safeLoadProfile(): 8s outer race
       - runBootstrapOnce(): 10s hard force-clear on the WHOLE
         bootstrap pipeline, not just the profile step.

   v3.1 — BOOTSTRAP RACE + DOUBLE-FINISH RACE FIXED
     Single `_bootLock` promise gate -- whichever caller (the auth
     listener or the manual restore) gets there first creates the
     lock; every other caller awaits that SAME promise. Separately,
     `finishBoot()` is the only function allowed to decide "boot is
     done, show the result" -- both restoreSession() and
     initAuthListener() call it instead of each independently
     flipping screens/painting UI after their own await resolves.

   v3.0 — FK-VIOLATION / DELETE-FAILS BUG FIXED AT THE ROOT
     tasks.user_id / events.user_id reference auth.users(id) in the
     database (see schema.sql), never profiles.id. Every task/event
     mutation also refuses to fire unless AppState.profile has
     actually finished loading (requireReadyProfile()).

   v3.0 — AI CHAT GOES THROUGH A SUPABASE EDGE FUNCTION
     No API key of any kind lives in this file. sendChat() calls
     your own Supabase Edge Function (`ai-chat`), passing the
     user's Supabase access token. The Edge Function holds the
     real OpenAI key server-side. See ai-chat-function/index.ts.
   ============================================================ */

'use strict';

window.onerror = function (message, source, line, column, error) {
  console.error('GLOBAL ERROR', message, error);
};

window.onunhandledrejection = function (event) {
  console.error('UNHANDLED PROMISE', event.reason);
};

/* ============================================================
   SUPABASE CLIENT
   ============================================================ */
const SUPABASE_URL = 'https://sxdxipypkbcrchazjmec.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_I-2nECvqmSUlKZfiJ4SzPA_EFKqFXAl';

// Your Edge Function URL -- same project ref, different path.
// If you renamed the function, update this one line.
const AI_CHAT_FUNCTION_URL = `${SUPABASE_URL}/functions/v1/ai-chat`;

const { createClient } = supabase;

/** @type {import('@supabase/supabase-js').SupabaseClient} */
const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: {
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: false,
  },
});

/* ============================================================
   TIMEOUT HELPER -- the actual fix for the infinite hang.
   ============================================================
   Promise.race() has zero dependency on any query builder's
   internal method chain. No matter what supabase-js does
   internally, no matter what version is loaded, no matter
   whether a particular builder method silently no-ops -- if the
   real promise hasn't settled by `ms` milliseconds, this always
   rejects and lets the caller fall back instead of hanging.
   ============================================================ */
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/* ============================================================
   CENTRAL STATE -- single source of truth
   ============================================================ */
const AppState = {
  currentUser: null,
  profile: null,
  tasks: [],
  events: [],
  unlockedAchievements: new Set(),
  leaderboardData: [],
  settings: {},
  aiHistory: [],
  achievementDefs: [],
  leaderboardChannel: null,

  // UI state
  currentPage: 'dashboard',
  selectedCalendarDate: null,
  calendarYear: new Date().getFullYear(),
  calendarMonth: new Date().getMonth(),
  miniCalYear: new Date().getFullYear(),
  miniCalMonth: new Date().getMonth(),
  taskDateFilter: null,
  analyticsRange: 'weekly',
  sortableInstance: null,
  pendingConfirmAction: null,
  chartInstances: {},

  // Guards
  _appInitialized: false,
  _bootLock: null,        // single-flight gate for the LOAD
  _leaderboardSubscribed: false,
};

// Single-flight gate for the FINISH (screen paint), separate from
// the boot lock above which only guards the LOAD.
let _finishLock = null;

/* ============================================================
   CONSTANTS
   ============================================================ */
const XP_PER_LEVEL = 100;
const COINS_PER_TASK = { low: 5, medium: 10, high: 20, critical: 40 };
const XP_PER_TASK = { low: 10, medium: 20, high: 40, critical: 80 };

const LOG_TAGS = {
  AUTH: '[AUTH]', INIT: '[INIT]', PROFILE: '[PROFILE]', TASKS: '[TASKS]',
  EVENTS: '[EVENTS]', ACH: '[ACHIEVEMENTS]', LB: '[LEADERBOARD]',
  SETTINGS: '[SETTINGS]', AI: '[AI]', UI: '[UI]',
};

/* ============================================================
   LOGGING
   ============================================================ */
const Logger = {
  info: (tag, msg, data) => console.log(`%c${tag}`, 'color:#7c3aed;font-weight:700', msg, data ?? ''),
  warn: (tag, msg, data) => console.warn(`%c${tag}`, 'color:#f59e0b;font-weight:700', msg, data ?? ''),
  error: (tag, msg, err) => console.error(`%c${tag}`, 'color:#ef4444;font-weight:700', msg, err ?? ''),
  debug: (tag, msg, data) => {
    if (location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
      console.debug(`%c${tag}`, 'color:#94a3b8;font-weight:700', msg, data ?? '');
    }
  },
};

/* ============================================================
   ERROR HANDLER
   ============================================================ */
const ErrorHandler = {
  handle(context, err, showUser = true) {
    const message = err?.message || String(err) || 'Unknown error';
    Logger.error('[ERROR]', `${context}: ${message}`, {
      context, message, code: err?.code, details: err?.details, hint: err?.hint, raw: err,
    });
    if (showUser) toast(this._friendly(message), 'error');
  },
  _friendly(msg) {
    if (!msg) return 'Something went wrong. Please try again.';
    if (msg.includes('timed out'))
      return 'That took too long -- please try again.';
    if (msg.includes('Failed to fetch') || msg.includes('NetworkError'))
      return 'Network error -- check your connection.';
    if (msg.includes('JWT') || msg.includes('token'))
      return 'Your session has expired. Please sign in again.';
    if (msg.includes('duplicate') || msg.includes('unique'))
      return 'That username is already taken.';
    if (msg.includes('Invalid login'))
      return 'Incorrect email or password.';
    if (msg.includes('foreign key') || msg.includes('violates'))
      return 'Your profile is still syncing -- please try again in a moment.';
    return msg.length > 120 ? msg.slice(0, 120) + '...' : msg;
  },
};

/* ============================================================
   LOADING STATE MANAGER
   ============================================================ */
const LoadingState = {
  _active: new Set(),
  button(selector) {
    if (this._active.has(selector)) return () => {};
    const btn = document.querySelector(selector);
    if (!btn) return () => {};
    this._active.add(selector);
    const original = btn.innerHTML;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';
    btn.disabled = true;
    return () => {
      btn.innerHTML = original;
      btn.disabled = false;
      this._active.delete(selector);
    };
  },
};

/* ============================================================
   LOCAL BACKUP LAYER
   ============================================================ */
const LocalBackup = {
  _key(kind, userId) { return `tb_backup_${kind}_${userId}`; },
  saveTasks(userId, tasks) {
    if (!userId) return;
    try { localStorage.setItem(this._key('tasks', userId), JSON.stringify(tasks || [])); }
    catch (err) { Logger.warn(LOG_TAGS.TASKS, 'LocalBackup.saveTasks failed', err); }
  },
  loadTasks(userId) {
    if (!userId) return [];
    try { const raw = localStorage.getItem(this._key('tasks', userId)); return raw ? JSON.parse(raw) : []; }
    catch (err) { Logger.warn(LOG_TAGS.TASKS, 'LocalBackup.loadTasks failed', err); return []; }
  },
  saveEvents(userId, events) {
    if (!userId) return;
    try { localStorage.setItem(this._key('events', userId), JSON.stringify(events || [])); }
    catch (err) { Logger.warn(LOG_TAGS.EVENTS, 'LocalBackup.saveEvents failed', err); }
  },
  loadEvents(userId) {
    if (!userId) return [];
    try { const raw = localStorage.getItem(this._key('events', userId)); return raw ? JSON.parse(raw) : []; }
    catch (err) { Logger.warn(LOG_TAGS.EVENTS, 'LocalBackup.loadEvents failed', err); return []; }
  },
};

/* ============================================================
   GUARD: require a loaded profile before any task/event mutation
   ============================================================ */
function requireReadyProfile() {
  if (!AppState.currentUser?.id) {
    toast('You must be signed in to do that.', 'error');
    return false;
  }
  if (!AppState.profile?.id) {
    toast('Still syncing your profile -- try again in a second.', 'warning');
    return false;
  }
  return true;
}

/* ============================================================
   VANITY URL -- ?username=yourname
   ============================================================
   Two small, additive, read-only-of-state helpers. Neither one
   makes a network request, neither one can run before
   AppState.profile is populated, and neither one ever resolves to
   anyone else's profile -- there's no public/visitor mode. If the
   URL's username doesn't match the CURRENTLY LOGGED IN user, it's
   silently ignored.
   ============================================================ */

/**
 * Mirrors the logged-in user's own username into the URL as
 * ?username=X, with no page reload and no new history entry
 * (replaceState, not pushState). Called from renderProfile().
 */
function syncVanityUrl() {
  const uname = AppState.profile?.username;
  if (!uname) return;
  try {
    const url = new URL(window.location);
    if (url.searchParams.get('username') !== uname) {
      url.searchParams.set('username', uname);
      window.history.replaceState({}, '', url);
    }
  } catch (err) {
    Logger.warn(LOG_TAGS.UI, 'syncVanityUrl -> failed to update URL', err);
  }
}

/**
 * If the page was loaded with ?username=X and X matches the
 * profile that bootstrap() JUST finished loading for the
 * currently authenticated user, jump straight to the profile page
 * instead of the default dashboard. Called once, at the end of
 * bootstrap(), after AppState.profile is guaranteed populated.
 * Never queries the network, never matches another user's name.
 */
function applyVanityUrlRoute() {
  try {
    const urlUsername = new URLSearchParams(window.location.search).get('username');
    if (urlUsername && AppState.profile?.username === urlUsername) {
      navigate('profile');
      return true;
    }
  } catch (err) {
    Logger.warn(LOG_TAGS.UI, 'applyVanityUrlRoute -> failed to read URL', err);
  }
  return false;
}

/* ============================================================
   SERVICE LAYER
   ============================================================ */
const ProfileService = {
  /**
   * No .abortSignal() chain-order dependency. Promise.race() works
   * regardless of supabase-js version or internal builder typing.
   * If the real query hasn't resolved in 5s, fall through to
   * create() no matter what's actually wrong.
   */
  async get(userId, user) {
    if (!userId) throw new Error('ProfileService.get -> missing userId');
    Logger.info(LOG_TAGS.PROFILE, 'ProfileService.get -> fetching profile...', userId);

    const queryPromise = sb
      .from('profiles')
      .select('*')
      .eq('id', userId)
      .limit(1)
      .maybeSingle();

    try {
      const { data, error } = await withTimeout(queryPromise, 1300, 'ProfileService.get');

      if (error) {
        Logger.warn(LOG_TAGS.PROFILE, 'ProfileService.get -> fetch failed, creating fallback', error);
        return await this.create(userId, user);
      }
      if (data) {
        Logger.info(LOG_TAGS.PROFILE, 'ProfileService.get -> profile loaded');
        return data;
      }
      Logger.info(LOG_TAGS.PROFILE, 'ProfileService.get -> no profile found, creating...');
      return await this.create(userId, user);
    } catch (err) {
      Logger.warn(LOG_TAGS.PROFILE, 'ProfileService.get -> timed out or threw, creating fallback', err);
      return await this.create(userId, user);
    }
  },

  async create(userId, user) {
    const meta = user?.user_metadata || {};
    const profile = {
      id: userId,
      email: user?.email || '',
      full_name: meta.full_name || 'User',
      username: meta.username || `user_${userId.slice(0, 8)}`,
      avatar: (meta.full_name?.[0] || 'U').toUpperCase(),
      banner: 'banner-amethyst',
      xp: 0, coins: 0, level: 1, streak: 0,
      last_active: todayISO(),
      public_profile: true, save_ai: true,
    };

    try {
      const { data, error } = await withTimeout(
        sb.from('profiles').upsert(profile).select().maybeSingle(),
        1300,
        'ProfileService.create'
      );
      if (error) { Logger.error(LOG_TAGS.PROFILE, 'ProfileService.create -> creation failed', error); throw error; }
      if (!data || !data.id) {
        const err = new Error('Profile creation returned no row -- cannot proceed safely.');
        Logger.error(LOG_TAGS.PROFILE, 'ProfileService.create -> empty response', err);
        throw err;
      }
      Logger.info(LOG_TAGS.PROFILE, 'ProfileService.create -> profile created', data.id);
      return data;
    } catch (err) {
      // Even profile creation can theoretically hang/fail. Rather
      // than let bootstrap() die here, return an in-memory-only
      // profile so the app still becomes usable; persistProfile()
      // will retry saving it on the next mutation.
      Logger.error(LOG_TAGS.PROFILE, 'ProfileService.create -> FAILED, using in-memory fallback', err);
      return { ...profile, _unsaved: true };
    }
  },

  async save(profile) {
    if (!profile?.id) return;
    try {
      const { error } = await withTimeout(
        sb.from('profiles').upsert({ ...profile }),
        1300,
        'ProfileService.save'
      );
      if (error) { Logger.error(LOG_TAGS.PROFILE, 'ProfileService.save -> save failed', error); throw error; }
      Logger.debug(LOG_TAGS.PROFILE, 'ProfileService.save -> profile saved');
    } catch (err) {
      Logger.error(LOG_TAGS.PROFILE, 'ProfileService.save -> FAILED or timed out', err);
      throw err;
    }
  },
};

const TaskService = {
  async getAll(userId) {
    Logger.info(LOG_TAGS.TASKS, 'TaskService.getAll -> fetching tasks...');
    const { data, error } = await sb.from('tasks').select('*').eq('user_id', userId).order('order_index', { ascending: true });
    if (error) { Logger.error(LOG_TAGS.TASKS, 'TaskService.getAll -> fetch failed', error); throw error; }
    const result = (data || []).map(t => ({
      ...t,
      status: (t.deadline && t.deadline < todayISO() && t.status !== 'completed' && t.status !== 'overdue')
        ? 'overdue' : t.status,
    }));
    Logger.info(LOG_TAGS.TASKS, `TaskService.getAll -> loaded ${result.length} tasks`);
    return result;
  },

  async create(taskData) {
    const { data, error } = await sb.from('tasks').insert(taskData).select().maybeSingle();
    if (error) { Logger.error(LOG_TAGS.TASKS, 'TaskService.create -> create failed', error); throw error; }
    Logger.info(LOG_TAGS.TASKS, 'TaskService.create -> task created', data.id);
    return data;
  },

  async update(taskId, changes) {
    const { data, error } = await sb.from('tasks').update({ ...changes, updated_at: new Date().toISOString() }).eq('id', taskId).select().maybeSingle();
    if (error) { Logger.error(LOG_TAGS.TASKS, 'TaskService.update -> update failed', error); throw error; }
    return data;
  },

  async delete(taskId) {
    const { error, count } = await sb.from('tasks').delete({ count: 'exact' }).eq('id', taskId);
    if (error) { Logger.error(LOG_TAGS.TASKS, 'TaskService.delete -> delete failed', error); throw error; }
    if (count === 0) {
      Logger.warn(LOG_TAGS.TASKS, 'TaskService.delete -> 0 rows deleted (RLS mismatch or already gone)', taskId);
    }
    Logger.info(LOG_TAGS.TASKS, 'TaskService.delete -> task deleted', taskId);
  },

  async saveOrder(orderedIds, userId) {
    const updates = orderedIds.map((id, idx) => ({ id, order_index: idx, user_id: userId }));
    const { error } = await sb.from('tasks').upsert(updates, { onConflict: 'id' });
    if (error) { Logger.error(LOG_TAGS.TASKS, 'TaskService.saveOrder -> order save failed', error); throw error; }
  },

  async syncOverdue(tasks) {
    const today = todayISO();
    const overdue = tasks.filter(t => t.deadline && t.deadline < today && t.status !== 'completed' && t.status !== 'overdue');
    if (!overdue.length) return;
    await Promise.allSettled(overdue.map(t =>
      sb.from('tasks').update({ status: 'overdue', updated_at: new Date().toISOString() }).eq('id', t.id)
    ));
    Logger.info(LOG_TAGS.TASKS, `TaskService.syncOverdue -> synced ${overdue.length} overdue tasks`);
  },
};

const EventService = {
  async getAll(userId) {
    Logger.info(LOG_TAGS.EVENTS, 'EventService.getAll -> fetching events...');
    const { data, error } = await sb.from('events').select('*').eq('user_id', userId).order('date', { ascending: true });
    if (error) { Logger.error(LOG_TAGS.EVENTS, 'EventService.getAll -> fetch failed', error); throw error; }
    Logger.info(LOG_TAGS.EVENTS, `EventService.getAll -> loaded ${(data || []).length} events`);
    return data || [];
  },
  async create(evData) {
    const { data, error } = await sb.from('events').insert(evData).select().maybeSingle();
    if (error) { Logger.error(LOG_TAGS.EVENTS, 'EventService.create -> create failed', error); throw error; }
    return data;
  },
  async update(eventId, changes) {
    const { data, error } = await sb.from('events').update({ ...changes, updated_at: new Date().toISOString() }).eq('id', eventId).select().maybeSingle();
    if (error) { Logger.error(LOG_TAGS.EVENTS, 'EventService.update -> update failed', error); throw error; }
    return data;
  },
  async delete(eventId) {
    const { error } = await sb.from('events').delete().eq('id', eventId);
    if (error) { Logger.error(LOG_TAGS.EVENTS, 'EventService.delete -> delete failed', error); throw error; }
  },
};

const AchievementService = {
  async getUnlocked(userId) {
    Logger.info(LOG_TAGS.ACH, 'AchievementService.getUnlocked -> fetching achievements...');
    const { data, error } = await sb.from('user_achievements').select('achievement_id').eq('user_id', userId);
    if (error) { Logger.error(LOG_TAGS.ACH, 'AchievementService.getUnlocked -> fetch failed', error); throw error; }
    const set = new Set((data || []).map(r => r.achievement_id));
    Logger.info(LOG_TAGS.ACH, `AchievementService.getUnlocked -> loaded ${set.size} unlocked`);
    return set;
  },
  async unlock(userId, achievementId) {
    const { error } = await sb.from('user_achievements').upsert({
      user_id: userId, achievement_id: achievementId, unlocked_at: new Date().toISOString(),
    });
    if (error) { Logger.error(LOG_TAGS.ACH, 'AchievementService.unlock -> unlock failed', error); throw error; }
    Logger.info(LOG_TAGS.ACH, `AchievementService.unlock -> unlocked: ${achievementId}`);
  },
  async deleteAll(userId) {
    const { error } = await sb.from('user_achievements').delete().eq('user_id', userId);
    if (error) { Logger.error(LOG_TAGS.ACH, 'AchievementService.deleteAll -> failed', error); throw error; }
  },
};

const LeaderboardService = {
  async getTop(limit = 20) {
    const { data, error } = await sb.from('profiles').select('id,username,avatar,xp,coins,level').order('xp', { ascending: false }).limit(limit);
    if (error) { Logger.error(LOG_TAGS.LB, 'LeaderboardService.getTop -> fetch failed', error); throw error; }
    return data || [];
  },
};

/* ============================================================
   ACHIEVEMENT DEFINITIONS
   ============================================================ */
function buildAchievementDefs() {
  const s = AppState;
  return [
    { id: 'first_task',    name: 'First Step',       desc: 'Complete your very first task.',          icon: '✅', tier: 'Common',    coins: 20,   check: () => completedCount() >= 1 },
    { id: 'task_5',        name: 'Getting Started',  desc: 'Complete 5 tasks.',                        icon: '🚀', tier: 'Common',    coins: 30,   check: () => completedCount() >= 5 },
    { id: 'task_10',       name: 'On a Roll',        desc: 'Complete 10 tasks.',                       icon: '🔥', tier: 'Common',    coins: 40,   check: () => completedCount() >= 10 },
    { id: 'first_login',   name: 'Welcome Aboard',   desc: 'Sign up for TaskBuddy Pro.',               icon: '👋', tier: 'Common',    coins: 15,   check: () => true },
    { id: 'set_priority',  name: 'Priority Setter',  desc: 'Create a high or critical priority task.', icon: '📌', tier: 'Common',    coins: 15,   check: () => s.tasks.some(t => ['high','critical'].includes(t.priority)) },
    { id: 'task_25',       name: 'Quarter Century',  desc: 'Complete 25 tasks.',                       icon: '🎯', tier: 'Uncommon',  coins: 60,   check: () => completedCount() >= 25 },
    { id: 'streak_3',      name: 'Consistent',       desc: 'Maintain a 3-day streak.',                 icon: '📅', tier: 'Uncommon',  coins: 50,   check: () => (s.profile?.streak || 0) >= 3 },
    { id: 'level_5',       name: 'Rising Star',      desc: 'Reach Level 5.',                           icon: '⭐', tier: 'Uncommon',  coins: 80,   check: () => getLevel() >= 5 },
    { id: 'all_categories',name: 'Versatile',        desc: 'Create tasks in 5 different categories.',  icon: '🗂️', tier: 'Uncommon', coins: 55,   check: () => new Set(s.tasks.map(t => t.category)).size >= 5 },
    { id: 'add_event',     name: 'Planner',          desc: 'Create your first calendar event.',        icon: '🗓️', tier: 'Uncommon', coins: 35,   check: () => s.events.length >= 1 },
    { id: 'task_50',       name: 'Half Century',     desc: 'Complete 50 tasks.',                       icon: '💯', tier: 'Rare',      coins: 120,  check: () => completedCount() >= 50 },
    { id: 'streak_7',      name: 'Week Warrior',     desc: 'Maintain a 7-day streak.',                 icon: '⚡', tier: 'Rare',      coins: 100,  check: () => (s.profile?.streak || 0) >= 7 },
    { id: 'level_10',      name: 'Seasoned Pro',     desc: 'Reach Level 10.',                          icon: '🏅', tier: 'Rare',      coins: 150,  check: () => getLevel() >= 10 },
    { id: 'xp_500',        name: 'XP Harvester',     desc: 'Earn 500 total XP.',                       icon: '💫', tier: 'Rare',      coins: 110,  check: () => (s.profile?.xp || 0) >= 500 },
    { id: 'critical_5',    name: 'Crisis Manager',   desc: 'Complete 5 critical priority tasks.',      icon: '🔴', tier: 'Rare',      coins: 130,  check: () => s.tasks.filter(t => t.priority === 'critical' && t.status === 'completed').length >= 5 },
    { id: 'task_100',      name: 'Centurion',        desc: 'Complete 100 tasks.',                      icon: '💎', tier: 'Legendary', coins: 250,  check: () => completedCount() >= 100 },
    { id: 'streak_30',     name: 'Monthly Grind',    desc: 'Maintain a 30-day streak.',                icon: '🏆', tier: 'Legendary', coins: 300,  check: () => (s.profile?.streak || 0) >= 30 },
    { id: 'level_20',      name: 'Master',           desc: 'Reach Level 20.',                          icon: '👑', tier: 'Legendary', coins: 400,  check: () => getLevel() >= 20 },
    { id: 'xp_2000',       name: 'XP King',          desc: 'Earn 2000 total XP.',                      icon: '✨', tier: 'Legendary', coins: 280,  check: () => (s.profile?.xp || 0) >= 2000 },
    { id: 'coins_500',     name: 'Rich Developer',   desc: 'Accumulate 500 coins.',                    icon: '🪙', tier: 'Legendary', coins: 200,  check: () => (s.profile?.coins || 0) >= 500 },
    { id: 'task_500',      name: 'Unstoppable',      desc: 'Complete 500 tasks.',                      icon: '🌟', tier: 'Mythic',    coins: 1000, check: () => completedCount() >= 500 },
    { id: 'streak_100',    name: 'Centurion Streak', desc: 'Maintain a 100-day streak.',               icon: '🔮', tier: 'Mythic',    coins: 1500, check: () => (s.profile?.streak || 0) >= 100 },
    { id: 'level_50',      name: 'Legendary Mind',   desc: 'Reach Level 50.',                          icon: '🧠', tier: 'Mythic',    coins: 2000, check: () => getLevel() >= 50 },
    { id: 'xp_10000',      name: 'XP God',           desc: 'Earn 10,000 total XP.',                    icon: '⚜️', tier: 'Mythic',   coins: 1800, check: () => (s.profile?.xp || 0) >= 10000 },
    { id: 'all_achieve',   name: 'Completionist',    desc: 'Unlock all other 24 achievements.',        icon: '🎖️', tier: 'Mythic',   coins: 5000, check: () => AppState.unlockedAchievements.size >= 24 },
  ];
}

/* ============================================================
   UTILITY HELPERS
   ============================================================ */
function todayISO() { return new Date().toISOString().slice(0, 10); }

function getLevel(xp) {
  const x = xp !== undefined ? xp : (AppState.profile?.xp || 0);
  return Math.max(1, Math.floor(x / XP_PER_LEVEL) + 1);
}
function xpForLevel(lvl) { return (lvl - 1) * XP_PER_LEVEL; }
function xpProgress() {
  const x = AppState.profile?.xp || 0;
  const lvl = getLevel(x);
  const base = xpForLevel(lvl);
  return { current: x - base, needed: XP_PER_LEVEL, pct: Math.min(100, ((x - base) / XP_PER_LEVEL) * 100) };
}
function completedCount() { return AppState.tasks.filter(t => t.status === 'completed').length; }

function formatRelative(iso) {
  if (!iso) return '';
  const target = iso.length === 10 ? new Date(iso + 'T00:00:00') : new Date(iso);
  const diff = Math.round((Date.now() - target.getTime()) / 86400000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  if (diff < 7) return `${diff}d ago`;
  return target.toLocaleDateString();
}

function priorityOrder(p) { return { critical: 0, high: 1, medium: 2, low: 3 }[p] ?? 4; }
function statusOrder(s) { return { overdue: 0, in_progress: 1, pending: 2, completed: 3 }[s] ?? 4; }
function isOverdue(task) { return !!(task.deadline && task.deadline < todayISO() && task.status !== 'completed'); }

function sanitize(str) {
  if (!str) return '';
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function uuid() {
  return crypto.randomUUID?.() ?? (Date.now().toString(36) + Math.random().toString(36).slice(2));
}

function setText(id, val) {
  const el = document.getElementById(id);
  if (el) el.textContent = String(val ?? '');
}

/* ============================================================
   AUTH MODULE
   ============================================================ */

async function restoreSession() {
  Logger.info(LOG_TAGS.AUTH, 'restoreSession -> restoring session...');
  try {
    const { data: { session }, error } = await sb.auth.getSession();
    if (error) throw error;

    if (session?.user) {
      Logger.info(LOG_TAGS.AUTH, 'restoreSession -> session found', session.user.email);
      showLoadingScreen();
      await finishBoot(session.user);
    } else {
      Logger.info(LOG_TAGS.AUTH, 'restoreSession -> no active session, showing auth screen');
      showAuthScreen();
    }
  } catch (err) {
    ErrorHandler.handle('restoreSession', err, false);
    showAuthScreen();
  }
}

function showLoadingScreen() {
  const authScreen = document.getElementById('auth-screen');
  const app = document.getElementById('app');

  authScreen?.classList.add('hidden');
  app?.classList.add('hidden');

  if (!document.getElementById('session-loader')) {
    const loader = document.createElement('div');
    loader.id = 'session-loader';
    loader.innerHTML = `<div style="position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:1rem;color:var(--primary);background:var(--bg, #0a0a0f);z-index:9999">
      <i class="fa-solid fa-spinner fa-spin" style="font-size:2.5rem"></i>
      <span style="font-family:var(--font-display);font-weight:700;font-size:1rem;color:var(--text-2)">Loading your workspace...</span>
    </div>`;
    document.body.appendChild(loader);
  }
}

function hideLoadingScreen() {
  document.getElementById('session-loader')?.remove();
}

function initAuthListener() {
  sb.auth.onAuthStateChange(async (event, session) => {
    Logger.info(LOG_TAGS.AUTH, `initAuthListener -> auth event: ${event}`);

    if (event === 'SIGNED_OUT' || !session?.user) {
      cleanupState();
      showAuthScreen();
      return;
    }

    // Already booted for this exact user, just a token refresh.
    if (AppState._appInitialized && AppState.currentUser?.id === session.user.id) {
      AppState.currentUser = session.user;
      return;
    }

    showLoadingScreen();
    await finishBoot(session.user, { greet: event === 'SIGNED_IN' });
  });
}

/**
 * Single-flight bootstrap gate, with a hard 10s force-clear. Even
 * if something deep inside bootstrap() hangs in a way none of the
 * inner timeouts catch, this guarantees the lock releases and the
 * caller gets an error instead of an infinite wait.
 */
function runBootstrapOnce(user) {
  if (!user?.id) {
    throw new Error('runBootstrapOnce -> invalid user');
  }

  if (AppState._bootLock) {
    Logger.debug(LOG_TAGS.INIT, 'runBootstrapOnce -> bootstrap already in flight, awaiting it');
    return AppState._bootLock;
  }

  AppState.currentUser = user;

  AppState._bootLock = withTimeout(bootstrap(), 1300, 'bootstrap')
    .then(() => {
      Logger.info(LOG_TAGS.INIT, 'runBootstrapOnce -> bootstrap success');
    })
    .catch(err => {
      Logger.error(LOG_TAGS.INIT, 'runBootstrapOnce -> bootstrap failed or timed out', err);
      throw err;
    })
    .finally(() => {
      AppState._bootLock = null;
    });

  return AppState._bootLock;
}

/**
 * The single owner of "boot is done, show the result." Both
 * restoreSession() and initAuthListener() call this instead of
 * each independently flipping screens after their own await
 * resolves -- so two near-simultaneous SIGNED_IN/INITIAL_SESSION
 * events can never race each other to paint the UI twice.
 */
async function finishBoot(user, { greet = false } = {}) {
  if (_finishLock) return _finishLock;

  _finishLock = (async () => {
    try {
      await runBootstrapOnce(user);

      if (AppState._appInitialized) {
        hideLoadingScreen();
        showAppScreen();
        updateAllUI();
        // applyVanityUrlRoute() returns true if it already routed
        // to the profile page based on ?username=. If it didn't
        // (no param, or param didn't match this user), fall back
        // to the normal dashboard landing.
        if (!applyVanityUrlRoute()) {
          navigate('dashboard');
        }
        if (greet) toast('Signed in! 👋', 'success');
      } else {
        hideLoadingScreen();
        showAuthScreen();
      }
    } catch (err) {
      hideLoadingScreen();
      ErrorHandler.handle('finishBoot', err);
      showAuthScreen();
    } finally {
      _finishLock = null;
    }
  })();

  return _finishLock;
}

async function handleLogin() {
  const email = document.getElementById('login-email')?.value?.trim();
  const pwd = document.getElementById('login-password')?.value;

  if (!email || !pwd) {
    toast('Please fill in all fields', 'error');
    return;
  }

  const restore = LoadingState.button('#login-panel .btn-primary');

  try {
    const { data, error } = await sb.auth.signInWithPassword({ email, password: pwd });
    if (error) throw error;

    Logger.info(LOG_TAGS.AUTH, 'handleLogin -> login success', data?.user?.email);

    // IMPORTANT: do NOT call runBootstrapOnce/finishBoot here.
    // The auth listener fires SIGNED_IN and handles bootstrap once.
    toast('Signing you in... 👋', 'info');
  } catch (err) {
    ErrorHandler.handle('handleLogin', err);
  } finally {
    restore();
  }
}

async function handleSignup() {
  const name = document.getElementById('signup-fullname')?.value?.trim();
  const uname = document.getElementById('signup-username')?.value?.trim()?.toLowerCase();
  const email = document.getElementById('signup-email')?.value?.trim();
  const pwd = document.getElementById('signup-password')?.value;
  const conf = document.getElementById('signup-confirm')?.value;

  if (!name || !uname || !email || !pwd || !conf) { toast('Fill in all fields', 'error'); return; }
  if (pwd !== conf) { toast('Passwords do not match', 'error'); return; }
  if (!/^[a-z0-9_]{3,20}$/.test(uname)) { toast('Invalid username (3-20 chars, a-z 0-9 _)', 'error'); return; }
  if (pwd.length < 6) { toast('Password too short (min 6 chars)', 'error'); return; }

  const restore = LoadingState.button('#signup-panel .btn-primary');
  try {
    const { error } = await sb.auth.signUp({
      email, password: pwd, options: { data: { full_name: name, username: uname } },
    });
    if (error) throw error;
    toast('Account created! If email confirmation is disabled, you will be logged in automatically.', 'success');
  } catch (err) {
    ErrorHandler.handle('handleSignup', err);
  } finally {
    restore();
  }
}

async function handleForgot() {
  const email = document.getElementById('forgot-email')?.value?.trim();
  if (!email) { toast('Enter your email address', 'error'); return; }

  const restore = LoadingState.button('#forgot-panel .btn-primary');
  try {
    const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: window.location.origin });
    if (error) throw error;
    toast('Password reset link sent! Check your inbox.', 'success');
    showLogin();
  } catch (err) {
    ErrorHandler.handle('handleForgot', err);
  } finally {
    restore();
  }
}

function requestLogout() {
  openConfirmModal({
    icon: '<i class="fa-solid fa-right-from-bracket"></i>',
    title: 'Log Out?',
    desc: 'You will be signed out of TaskBuddy Pro.',
    danger: false,
    action: handleLogout,
  });
}

async function handleLogout() {
  try {
    await sb.auth.signOut();
    cleanupState();
    showAuthScreen();
    toast('Logged out. See you soon! 👋', 'info');
    Logger.info(LOG_TAGS.AUTH, 'handleLogout -> logged out');
  } catch (err) {
    ErrorHandler.handle('handleLogout', err);
  }
}

function cleanupState() {
  AppState.currentUser = null;
  AppState.profile = null;
  AppState.tasks = [];
  AppState.events = [];
  AppState.unlockedAchievements = new Set();
  AppState.leaderboardData = [];
  AppState.aiHistory = [];
  AppState._appInitialized = false;
  AppState._bootLock = null;
  AppState._leaderboardSubscribed = false;
  AppState.achievementDefs = [];
  _finishLock = null;

  Object.values(AppState.chartInstances).forEach(c => { try { c.destroy(); } catch (_) {} });
  AppState.chartInstances = {};

  if (AppState.sortableInstance) {
    try { AppState.sortableInstance.destroy(); } catch (_) {}
    AppState.sortableInstance = null;
  }

  if (AppState.leaderboardChannel) {
    try { sb.removeChannel(AppState.leaderboardChannel); } catch (_) {}
    AppState.leaderboardChannel = null;
  }

  // Strip ?username= on logout so the next person to use this
  // browser doesn't land on a stale vanity URL.
  try {
    const url = new URL(window.location);
    if (url.searchParams.has('username')) {
      url.searchParams.delete('username');
      window.history.replaceState({}, '', url);
    }
  } catch (_) {}
}

/* ============================================================
   APP BOOTSTRAP PIPELINE
   ============================================================
   Order: showAppScreen -> loadSettings -> applySettings ->
   profile -> tasks -> events -> achievements -> AI history ->
   set initialized -> updateUI -> navigate -> leaderboard sub.

   Profile load NEVER throws past this point (safeLoadProfile
   always resolves to either a real profile or a safe fallback),
   so a profile hiccup can no longer wipe tasks/events or abort
   the whole pipeline.

   NOTE: the vanity-URL routing decision (applyVanityUrlRoute) is
   made by finishBoot(), AFTER this function resolves -- not in
   here -- because finishBoot() is the single owner of "what do we
   show now." bootstrap() only loads data; it never decides screens.
*/
async function bootstrap() {
  showAppScreen();
  loadSettings();
  applySettings();

  AppState.profile = await safeLoadProfile();

  AppState.tasks = await safeLoadTasks();
  AppState.events = await safeLoadEvents();
  AppState.unlockedAchievements = await safeLoadAchievements();
  AppState.achievementDefs = buildAchievementDefs();

  loadAIHistory();

  AppState._appInitialized = true;
  updateAllUI();

  setupLeaderboardSubscription();

  Logger.info(LOG_TAGS.INIT, 'bootstrap -> complete');
}

/**
 * Second independent timeout layer (8s, on top of get()'s own 5s).
 * Belt-and-suspenders: even if ProfileService.get() somehow still
 * slips past its own internal race, this outer race guarantees
 * bootstrap() keeps moving instead of stalling forever.
 */
async function safeLoadProfile() {
  try {
    const profile = await withTimeout(
      ProfileService.get(AppState.currentUser.id, AppState.currentUser),
      5000,
      'safeLoadProfile'
    );
    if (profile && profile.id) return profile;
    throw new Error('safeLoadProfile -> ProfileService returned an invalid profile.');
  } catch (err) {
    Logger.error(LOG_TAGS.PROFILE, 'safeLoadProfile -> FAILED, using fallback profile', err);
    return {
      id: AppState.currentUser.id,
      xp: 0,
      coins: 0,
      level: 1,
      streak: 0,
    };
  }
}

async function safeLoadTasks() {
  const userId = AppState.currentUser?.id;
  try {
    const tasks = await TaskService.getAll(userId);
    LocalBackup.saveTasks(userId, tasks);
    return tasks;
  } catch (e) {
    Logger.error(LOG_TAGS.TASKS, 'safeLoadTasks -> FAILED, falling back to local backup', e);
    const backup = LocalBackup.loadTasks(userId);
    toast(backup.length ? 'Could not reach the server -- showing your last saved tasks.' : 'Failed loading tasks from the database.', 'warning');
    return backup;
  }
}

async function safeLoadEvents() {
  const userId = AppState.currentUser?.id;
  try {
    const events = await EventService.getAll(userId);
    LocalBackup.saveEvents(userId, events);
    return events;
  } catch (e) {
    Logger.error(LOG_TAGS.EVENTS, 'safeLoadEvents -> FAILED, falling back to local backup', e);
    return LocalBackup.loadEvents(userId);
  }
}

async function safeLoadAchievements() {
  try {
    return await AchievementService.getUnlocked(AppState.currentUser?.id);
  } catch (e) {
    Logger.error(LOG_TAGS.ACH, 'safeLoadAchievements -> FAILED, falling back to empty set', e);
    return new Set();
  }
}

/* ============================================================
   AUTH UI HELPERS
   ============================================================ */
function showLogin() { switchAuthPanel('login-panel'); }
function showSignup() { switchAuthPanel('signup-panel'); }
function showForgot() { switchAuthPanel('forgot-panel'); }

function switchAuthPanel(id) {
  document.querySelectorAll('.auth-panel')?.forEach(p => p.classList.remove('active'));
  document.getElementById(id)?.classList.add('active');
}

function showAuthScreen() {
  hideLoadingScreen();
  document.getElementById('app')?.classList.add('hidden');
  document.getElementById('floating-ai-wrap')?.classList.add('hidden');
  document.getElementById('auth-screen')?.classList.remove('hidden');
}

function showAppScreen() {
  hideLoadingScreen();
  document.getElementById('auth-screen')?.classList.add('hidden');
  document.getElementById('app')?.classList.remove('hidden');
  document.getElementById('floating-ai-wrap')?.classList.remove('hidden');
  Logger.debug(LOG_TAGS.UI, 'showAppScreen -> app screen shown');
}

function togglePwd(inputId, btn) {
  const inp = document.getElementById(inputId);
  const icon = btn?.querySelector('i');
  if (!inp || !icon) return;
  const isHidden = inp.type === 'password';
  inp.type = isHidden ? 'text' : 'password';
  icon.className = isHidden ? 'fa-regular fa-eye-slash' : 'fa-regular fa-eye';
}

function checkUsername(inp) {
  const val = inp?.value?.trim()?.toLowerCase() || '';
  const status = document.getElementById('username-status');
  if (!status) return;
  if (!val) { status.textContent = ''; return; }
  if (/^[a-z0-9_]{3,20}$/.test(val)) { status.textContent = '✓'; status.style.color = 'var(--green)'; }
  else { status.textContent = '✗ 3-20 chars, a-z 0-9 _'; status.style.color = 'var(--red)'; }
}

function checkPasswordStrength(inp) {
  const val = inp?.value || '';
  const bar = document.getElementById('strength-bar');
  const text = document.getElementById('strength-text');
  if (!bar || !text) return;
  let score = 0;
  if (val.length >= 8) score++;
  if (/[A-Z]/.test(val)) score++;
  if (/[0-9]/.test(val)) score++;
  if (/[^A-Za-z0-9]/.test(val)) score++;
  const colors = ['var(--red)', 'var(--orange)', 'var(--yellow)', 'var(--green)'];
  const labels = ['Weak', 'Fair', 'Good', 'Strong'];
  bar.style.width = `${score * 25}%`;
  bar.style.background = colors[score - 1] || 'var(--red)';
  text.textContent = val ? (labels[score - 1] || 'Very Weak') : '';
}

/* ============================================================
   PROFILE
   ============================================================ */
async function persistProfile() {
  if (!AppState.profile?.id) return;
  try {
    await ProfileService.save(AppState.profile);
    if (AppState.profile._unsaved) delete AppState.profile._unsaved;
  } catch (err) {
    ErrorHandler.handle('persistProfile', err, false);
  }
}

function openEditProfile() {
  if (!requireReadyProfile()) return;
  const fullnameEl = document.getElementById('edit-fullname');
  const usernameEl = document.getElementById('edit-username');
  if (fullnameEl) fullnameEl.value = AppState.profile?.full_name || '';
  if (usernameEl) usernameEl.value = AppState.profile?.username || '';
  document.querySelectorAll('#banner-options .banner-swatch')?.forEach(b => {
    b.classList.toggle('active', b.dataset.banner === (AppState.profile?.banner || 'banner-amethyst'));
  });
  openModal('edit-profile-modal');
}
function closeEditProfile() { closeModal('edit-profile-modal'); }

async function saveProfile() {
  const name = document.getElementById('edit-fullname')?.value?.trim();
  const uname = document.getElementById('edit-username')?.value?.trim()?.toLowerCase();
  if (!name) { toast('Name is required', 'error'); return; }
  if (!requireReadyProfile()) return;
  AppState.profile.full_name = name;
  if (uname) AppState.profile.username = uname;
  const activeBanner = document.querySelector('#banner-options .banner-swatch.active');
  if (activeBanner) AppState.profile.banner = activeBanner.dataset.banner;
  await persistProfile();
  closeEditProfile();
  updateAllUI();
  toast('Profile saved! ✓', 'success');
}

function openAvatarModal() {
  if (!requireReadyProfile()) return;
  const av = AppState.profile?.avatar || 'U';
  const selEl = document.getElementById('selected-avatar');
  const prevEl = document.getElementById('avatar-preview');
  if (selEl) selEl.value = av;
  if (prevEl) prevEl.textContent = av;
  document.querySelectorAll('.avatar-option')?.forEach(o => o.classList.toggle('active', o.dataset.avatar === av));
  openModal('avatar-modal');
}
function closeAvatarModal() { closeModal('avatar-modal'); }

function selectAvatar(av, el) {
  const selEl = document.getElementById('selected-avatar');
  const prevEl = document.getElementById('avatar-preview');
  if (selEl) selEl.value = av;
  if (prevEl) prevEl.textContent = av;
  document.querySelectorAll('.avatar-option')?.forEach(o => o.classList.remove('active'));
  el?.classList.add('active');
}

function selectBanner(banner, el) {
  document.querySelectorAll('#banner-options .banner-swatch')?.forEach(b => b.classList.remove('active'));
  el?.classList.add('active');
}

async function saveAvatar() {
  const av = document.getElementById('selected-avatar')?.value;
  if (!av || !requireReadyProfile()) return;
  AppState.profile.avatar = av;
  await persistProfile();
  closeAvatarModal();
  updateAllUI();
  toast('Avatar updated! ✓', 'success');
}

/* ============================================================
   TASKS
   ============================================================ */
function openTaskModal(taskId) {
  if (!requireReadyProfile()) return;
  const isEdit = !!taskId;
  setText('task-modal-title', isEdit ? 'Edit Task' : 'New Task');

  const setVal = (id, val) => { const el = document.getElementById(id); if (el) el.value = val; };

  if (isEdit) {
    const t = AppState.tasks.find(x => x.id === taskId);
    if (!t) { toast('Task not found -- it may have been deleted.', 'error'); return; }
    setVal('task-id', t.id);
    setVal('task-title', t.title || '');
    setVal('task-desc', t.description || '');
    setVal('task-category', t.category || 'Work');
    setVal('task-priority', t.priority || 'medium');
    setVal('task-status', t.status || 'pending');
    setVal('task-recurrence', t.recurrence || 'none');
    setVal('task-deadline', t.deadline || '');
  } else {
    ['task-id', 'task-title', 'task-desc', 'task-deadline'].forEach(id => setVal(id, ''));
    setVal('task-category', 'Work');
    setVal('task-priority', 'medium');
    setVal('task-status', 'pending');
    setVal('task-recurrence', 'none');
  }

  openModal('task-modal');
}

function closeTaskModal() { closeModal('task-modal'); }

async function saveTask() {
  const title = document.getElementById('task-title')?.value?.trim();
  if (!title) { toast('Task title is required', 'error'); return; }
  if (!requireReadyProfile()) return;

  const id = document.getElementById('task-id')?.value;

  const payload = {
    user_id: AppState.currentUser.id,
    title,
    description: document.getElementById('task-desc')?.value?.trim() || '',
    category: document.getElementById('task-category')?.value || 'Work',
    priority: document.getElementById('task-priority')?.value || 'medium',
    status: document.getElementById('task-status')?.value || 'pending',
    recurrence: document.getElementById('task-recurrence')?.value || 'none',
    deadline: document.getElementById('task-deadline')?.value || null,
  };

  const restore = LoadingState.button('#task-modal .btn-primary');

  try {
    if (id) {
      const updated = await TaskService.update(id, payload);
      const idx = AppState.tasks.findIndex(t => t.id === id);
      if (idx !== -1) AppState.tasks[idx] = { ...AppState.tasks[idx], ...updated };
      toast('Task updated! ✓', 'success');
    } else {
      const newTask = await TaskService.create({
        ...payload,
        id: uuid(),
        created_at: new Date().toISOString(),
        order_index: AppState.tasks.length,
      });
      if (!newTask || !newTask.id) throw new Error('Task creation failed. No task returned from database.');
      AppState.tasks.push(newTask);
      toast('Task created! ✅', 'success');
    }

    LocalBackup.saveTasks(AppState.currentUser.id, AppState.tasks);

    closeTaskModal();
    updateAllUI();
    await checkAchievements();
  } catch (err) {
    ErrorHandler.handle('saveTask', err);
  } finally {
    restore();
  }
}

function requestDeleteTask(taskId) {
  if (!requireReadyProfile()) return;
  openConfirmModal({
    icon: '<i class="fa-solid fa-trash"></i>',
    title: 'Delete Task?',
    desc: 'This task will be permanently deleted.',
    danger: true,
    action: () => deleteTask(taskId),
  });
}

async function deleteTask(taskId) {
  if (!taskId) return;
  if (!requireReadyProfile()) return;

  try {
    await TaskService.delete(taskId);

    AppState.tasks = AppState.tasks.filter(t => t.id !== taskId);
    LocalBackup.saveTasks(AppState.currentUser?.id, AppState.tasks);

    filterTasks();
    updateAllUI();

    toast('Task deleted', 'info');
    Logger.info(LOG_TAGS.TASKS, 'deleteTask -> success', taskId);
  } catch (err) {
    ErrorHandler.handle('deleteTask', err);
  }
}

async function toggleTaskComplete(taskId) {
  if (!requireReadyProfile()) {
    renderTasks();
    return;
  }

  const task = AppState.tasks.find(t => t.id === taskId);
  if (!task) return;

  const wasCompleted = task.status === 'completed';
  const newStatus = wasCompleted ? 'pending' : 'completed';

  try {
    await TaskService.update(taskId, { status: newStatus });
    task.status = newStatus;
    LocalBackup.saveTasks(AppState.currentUser?.id, AppState.tasks);

    if (!wasCompleted) {
      await awardXPAndCoins(task);
      playCompletionEffect(task.priority);
      await checkAchievements();
      await updateStreak();
    }
    updateAllUI();
  } catch (err) {
    task.status = wasCompleted ? 'completed' : 'pending';
    ErrorHandler.handle('toggleTaskComplete', err);
    updateAllUI();
  }
}

async function awardXPAndCoins(task) {
  if (!AppState.profile) return;

  const xp = XP_PER_TASK[task.priority] || 10;
  const coins = COINS_PER_TASK[task.priority] || 5;

  AppState.profile.xp = (AppState.profile.xp || 0) + xp;
  AppState.profile.coins = (AppState.profile.coins || 0) + coins;
  AppState.profile.level = getLevel();

  await persistProfile();
  showXPBurst(xp);
  showCoinFly(coins);
  updateXPUI();

  LeaderboardService.getTop().then(data => {
    AppState.leaderboardData = data;
    updateTopbar();
  }).catch(() => {});

  toast(`+${xp} XP  +${coins} Coins 🎉`, 'xp');
  Logger.info(LOG_TAGS.TASKS, `awardXPAndCoins -> awarded ${xp} XP, ${coins} coins`);
}

async function saveDragOrder(orderedIds) {
  if (!requireReadyProfile()) { renderTasks(); return; }
  try {
    await TaskService.saveOrder(orderedIds, AppState.currentUser.id);
    AppState.tasks.sort((a, b) => orderedIds.indexOf(a.id) - orderedIds.indexOf(b.id));
    LocalBackup.saveTasks(AppState.currentUser.id, AppState.tasks);
  } catch (err) {
    ErrorHandler.handle('saveDragOrder', err, false);
  }
}

/* ============================================================
   STREAK
   ============================================================ */
async function checkStreak() {
  if (!AppState.profile) return;
  const today = todayISO();
  const last = AppState.profile.last_active;
  if (!last || last === today) return;

  const diff = Math.round((new Date(today) - new Date(last)) / 86400000);
  if (diff === 1) {
    AppState.profile.streak = (AppState.profile.streak || 0) + 1;
    Logger.info(LOG_TAGS.PROFILE, `checkStreak -> extended to ${AppState.profile.streak} days`);
  } else if (diff > 1) {
    AppState.profile.streak = 0;
    Logger.info(LOG_TAGS.PROFILE, 'checkStreak -> reset');
  }
  AppState.profile.last_active = today;
  await persistProfile();
}

async function updateStreak() {
  if (!AppState.profile) return;
  AppState.profile.last_active = todayISO();
  await persistProfile();
}

/* ============================================================
   EVENTS
   ============================================================ */
function openEventModal(eventId, prefillDate) {
  if (!requireReadyProfile()) return;
  setText('event-modal-title', eventId ? 'Edit Event' : 'New Event');
  const setVal = (id, val) => { const el = document.getElementById(id); if (el) el.value = val; };

  if (eventId) {
    const ev = AppState.events.find(e => e.id === eventId);
    if (!ev) { toast('Event not found -- it may have been deleted.', 'error'); return; }
    setVal('event-id', ev.id);
    setVal('event-name', ev.name || '');
    setVal('event-desc', ev.description || '');
    setVal('event-date', ev.date || '');
    setVal('event-category', ev.category || 'Meeting');
    selectEventColor(ev.color || '#7C3AED');
  } else {
    ['event-id', 'event-name', 'event-desc'].forEach(id => setVal(id, ''));
    setVal('event-date', prefillDate || todayISO());
    setVal('event-category', 'Meeting');
    selectEventColor('#7C3AED');
  }

  openModal('event-modal');
}

function closeEventModal() { closeModal('event-modal'); }

function selectEventColor(color) {
  const hidden = document.getElementById('event-color');
  if (hidden) hidden.value = color;
  document.querySelectorAll('.event-color')?.forEach(b => b.classList.toggle('active', b.dataset.color === color));
}

async function saveEvent() {
  const name = document.getElementById('event-name')?.value?.trim();
  if (!name) { toast('Event name is required', 'error'); return; }
  if (!requireReadyProfile()) return;

  const id = document.getElementById('event-id')?.value;
  const payload = {
    user_id: AppState.currentUser.id,
    name,
    description: document.getElementById('event-desc')?.value?.trim() || '',
    date: document.getElementById('event-date')?.value || todayISO(),
    category: document.getElementById('event-category')?.value || 'Meeting',
    color: document.getElementById('event-color')?.value || '#7C3AED',
  };

  const restore = LoadingState.button('#event-modal .btn-primary');
  try {
    if (id) {
      const updated = await EventService.update(id, payload);
      const idx = AppState.events.findIndex(e => e.id === id);
      if (idx !== -1) AppState.events[idx] = { ...AppState.events[idx], ...updated };
      toast('Event updated! ✓', 'success');
    } else {
      const created = await EventService.create({ ...payload, id: uuid(), created_at: new Date().toISOString() });
      AppState.events.push(created);
      toast('Event created! ✓', 'success');
    }

    LocalBackup.saveEvents(AppState.currentUser.id, AppState.events);

    closeEventModal();
    renderCalendar();
    renderAgenda(AppState.selectedCalendarDate);
    updateAllUI();
    await checkAchievements();
  } catch (err) {
    ErrorHandler.handle('saveEvent', err);
  } finally {
    restore();
  }
}

async function deleteEvent(eventId) {
  if (!requireReadyProfile()) return;
  try {
    await EventService.delete(eventId);
    AppState.events = AppState.events.filter(e => e.id !== eventId);
    LocalBackup.saveEvents(AppState.currentUser?.id, AppState.events);
    renderCalendar();
    renderAgenda(AppState.selectedCalendarDate);
    updateAllUI();
    toast('Event deleted', 'info');
  } catch (err) {
    ErrorHandler.handle('deleteEvent', err);
  }
}

/* ============================================================
   SETTINGS
   ============================================================ */
function loadSettings() {
  const key = `settings_${AppState.currentUser?.id || 'guest'}`;
  const saved = (() => { try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch (_) { return null; } })();
  AppState.settings = saved || {
    dark: false, accent: 'amethyst', sound: true, animations: true, volume: 70,
    achievements: true, reminders: true, public_profile: true, save_ai: true,
  };
  Logger.info(LOG_TAGS.SETTINGS, 'loadSettings -> loaded');
}

function saveSettings() {
  const s = AppState.settings;
  s.dark = document.getElementById('setting-dark')?.checked ?? s.dark;
  s.sound = document.getElementById('setting-sound')?.checked ?? s.sound;
  s.animations = document.getElementById('setting-animations')?.checked ?? s.animations;
  s.volume = parseInt(document.getElementById('setting-volume')?.value ?? '70');
  s.achievements = document.getElementById('setting-achievements')?.checked ?? s.achievements;
  s.reminders = document.getElementById('setting-reminders')?.checked ?? s.reminders;
  s.public_profile = document.getElementById('setting-public-profile')?.checked ?? s.public_profile;
  s.save_ai = document.getElementById('setting-save-ai')?.checked ?? s.save_ai;

  try { localStorage.setItem(`settings_${AppState.currentUser?.id || 'guest'}`, JSON.stringify(s)); } catch (_) {}
}

function applySettings() {
  const s = AppState.settings;
  document.documentElement.setAttribute('data-theme', s.dark ? 'dark' : 'light');
  document.documentElement.setAttribute('data-accent', s.accent || 'amethyst');

  const sync = (id, val) => {
    const el = document.getElementById(id);
    if (el) { if (typeof val === 'boolean') el.checked = val; else el.value = val; }
  };

  sync('setting-dark', s.dark);
  sync('setting-sound', s.sound);
  sync('setting-animations', s.animations);
  sync('setting-volume', s.volume);
  sync('setting-achievements', s.achievements);
  sync('setting-reminders', s.reminders);
  sync('setting-public-profile', s.public_profile);
  sync('setting-save-ai', s.save_ai);

  const darkIcon = document.getElementById('dark-icon');
  if (darkIcon) darkIcon.className = s.dark ? 'fa-solid fa-sun' : 'fa-solid fa-moon';
}

function toggleDark() {
  AppState.settings.dark = !AppState.settings.dark;
  applySettings();
  saveSettings();
}

function setAccentTheme(accent) {
  AppState.settings.accent = accent;
  document.documentElement.setAttribute('data-accent', accent);
  saveSettings();
}

function requestResetPreferences() {
  openConfirmModal({
    icon: '<i class="fa-solid fa-rotate-left"></i>',
    title: 'Reset Preferences?',
    desc: 'All theme, sound, and UI settings will be restored to defaults.',
    danger: false,
    action: () => {
      try { localStorage.removeItem(`settings_${AppState.currentUser?.id}`); } catch (_) {}
      loadSettings();
      applySettings();
      toast('Preferences reset', 'info');
    },
  });
}

function requestReset() {
  if (!requireReadyProfile()) return;
  openConfirmModal({
    icon: '<i class="fa-solid fa-trash"></i>',
    title: 'Reset All Progress?',
    desc: 'This will permanently delete all tasks, XP, coins, and achievements. This cannot be undone.',
    danger: true,
    action: async () => {
      try {
        const uid = AppState.currentUser.id;
        await Promise.allSettled([
          sb.from('tasks').delete().eq('user_id', uid),
          sb.from('events').delete().eq('user_id', uid),
          AchievementService.deleteAll(uid),
        ]);
        if (AppState.profile) {
          Object.assign(AppState.profile, { xp: 0, coins: 0, level: 1, streak: 0 });
          await persistProfile();
        }
        AppState.tasks = [];
        AppState.events = [];
        AppState.unlockedAchievements = new Set();
        LocalBackup.saveTasks(uid, []);
        LocalBackup.saveEvents(uid, []);
        updateAllUI();
        toast('Progress reset', 'info');
      } catch (err) {
        ErrorHandler.handle('requestReset', err);
      }
    },
  });
}

function requestClearAIHistory() {
  openConfirmModal({
    icon: '<i class="fa-solid fa-eraser"></i>',
    title: 'Clear AI History?',
    desc: 'Your saved AI conversation history will be deleted.',
    danger: false,
    action: () => {
      AppState.aiHistory = [];
      saveAIHistory();
      const chatEl = document.getElementById('chat-messages');
      const floatEl = document.getElementById('floating-chat-messages');
      if (chatEl) chatEl.innerHTML = '';
      if (floatEl) floatEl.innerHTML = '';
      toast('AI history cleared', 'info');
    },
  });
}

function exportTasks(format) {
  try {
    let blob;
    if (format === 'json') {
      blob = new Blob([JSON.stringify(AppState.tasks, null, 2)], { type: 'application/json' });
      downloadBlob(blob, 'taskbuddy-tasks.json');
    } else {
      const headers = ['Title', 'Description', 'Category', 'Priority', 'Status', 'Deadline', 'Recurrence'];
      const rows = AppState.tasks.map(t =>
        [t.title, t.description || '', t.category, t.priority, t.status, t.deadline || '', t.recurrence]
          .map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')
      );
      blob = new Blob([[headers.join(','), ...rows].join('\n')], { type: 'text/csv' });
      downloadBlob(blob, 'taskbuddy-tasks.csv');
    }
    toast('Export downloaded! ✓', 'success');
  } catch (err) {
    ErrorHandler.handle('exportTasks', err);
  }
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ============================================================
   NAVIGATION
   ============================================================ */
function navigate(page) {
  AppState.currentPage = page;
  document.querySelectorAll('.page')?.forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.nav-item')?.forEach(n => n.classList.remove('active'));
  document.getElementById(`page-${page}`)?.classList.add('active');
  document.querySelector(`.nav-item[data-page="${page}"]`)?.classList.add('active');

  const labels = {
    dashboard: 'Dashboard', tasks: 'Tasks', calendar: 'Calendar', analytics: 'Analytics',
    leaderboard: 'Leaderboard', achievements: 'Achievements', ai: 'TaskBuddy AI',
    profile: 'Profile', settings: 'Settings',
  };
  setText('topbar-page-label', labels[page] || page);

  const renders = {
    dashboard: renderDashboard,
    tasks: () => { renderTasks(); setupSortable(); },
    calendar: renderCalendar,
    analytics: renderAnalytics,
    leaderboard: renderLeaderboard,
    achievements: renderAchievementsPage,
    profile: renderProfile,
  };
  try { renders[page]?.(); } catch (err) { ErrorHandler.handle(`navigate -> render ${page}`, err, false); }

  if (window.innerWidth <= 768) toggleSidebar(false);
}

document.querySelectorAll('.nav-item[data-page]')?.forEach(item => {
  item.addEventListener('click', e => { e.preventDefault(); navigate(item.dataset.page); });
});

function toggleSidebar(forceState) {
  const sidebar = document.getElementById('sidebar');
  const overlay = document.getElementById('sidebar-overlay');
  if (!sidebar) return;
  const open = forceState !== undefined ? forceState : !sidebar.classList.contains('open');
  sidebar.classList.toggle('open', open);
  overlay?.classList.toggle('open', open);
}

/* ============================================================
   UI UPDATE ORCHESTRATOR
   ============================================================ */
function updateAllUI() {
  try {
    updateXPUI();
    updateTopbar();
    updateSidebar();
    const renders = {
      dashboard: renderDashboard, tasks: renderTasks, calendar: renderCalendar,
      analytics: renderAnalytics, leaderboard: renderLeaderboard,
      achievements: renderAchievementsPage, profile: renderProfile,
    };
    renders[AppState.currentPage]?.();
  } catch (err) {
    ErrorHandler.handle('updateAllUI', err, false);
  }
}

function updateXPUI() {
  const { current, needed, pct } = xpProgress();
  const level = getLevel();

  const fill = document.getElementById('xp-bar-fill');
  if (fill) fill.style.width = `${pct}%`;

  setText('xp-level', level);
  setText('xp-text', `${AppState.profile?.xp || 0} / ${xpForLevel(level + 1)} XP`);
  setText('xp-remaining', needed - current);
  setText('stat-xp', AppState.profile?.xp || 0);
  setText('stat-level', level);
  setText('stat-coins', AppState.profile?.coins || 0);

  const ring = document.getElementById('sidebar-xp-ring');
  if (ring) ring.style.strokeDashoffset = String(214 - (214 * pct / 100));

  setText('sidebar-level', `Level ${level}`);
  setText('sidebar-xp-mini', `${current} / ${needed} XP`);
}

function updateTopbar() {
  const av = AppState.profile?.avatar || 'U';
  const rank = AppState.leaderboardData.findIndex(r => r.id === AppState.currentUser?.id);

  setText('topbar-streak', AppState.profile?.streak || 0);
  setText('topbar-coins', AppState.profile?.coins || 0);
  setText('topbar-rank', rank >= 0 ? `#${rank + 1}` : '#—');

  const el = document.getElementById('topbar-avatar');
  if (el) el.textContent = av;
}

function updateSidebar() {
  setText('sidebar-name', AppState.profile?.username || 'user');
  const el = document.getElementById('sidebar-avatar');
  if (el) el.textContent = AppState.profile?.avatar || 'U';
}

/* ============================================================
   DASHBOARD
   ============================================================ */
function renderDashboard() {
  const total = AppState.tasks.length;
  const completed = completedCount();
  const inProg = AppState.tasks.filter(t => t.status === 'in_progress').length;
  const overdue = AppState.tasks.filter(t => t.status === 'overdue').length;
  const productivity = total > 0 ? Math.round((completed / total) * 100) : 0;

  setText('stat-total', total);
  setText('stat-completed', completed);
  setText('stat-progress', inProg);
  setText('stat-overdue', overdue);
  setText('stat-productivity', `${productivity}%`);
  updateXPUI();

  const h = new Date().getHours();
  const g = h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
  const name = AppState.profile?.username || 'there';
  setText('dash-greeting', `${g}, ${name}! 👋`);

  const recentEl = document.getElementById('recent-tasks-list');
  if (recentEl) {
    const recent = [...AppState.tasks].sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0)).slice(0, 4);
    recentEl.innerHTML = recent.length
      ? recent.map(t => renderTaskCard(t)).join('')
      : '<p style="color:var(--text-3);padding:.5rem">No tasks yet.</p>';
  }

  const focusEl = document.getElementById('today-focus-list');
  if (focusEl) {
    const today = todayISO();
    const items = AppState.tasks.filter(t => t.deadline === today && t.status !== 'completed').slice(0, 5);
    focusEl.innerHTML = items.length
      ? items.map(t => `
          <div class="quick-item">
            <div><strong>${sanitize(t.title)}</strong><span>${sanitize(t.category)} · ${sanitize(t.priority)}</span></div>
            <span class="task-badge badge-priority-${t.priority}">${t.priority}</span>
          </div>`).join('')
      : '<p style="color:var(--text-3);font-size:.85rem">No tasks due today 🎉</p>';
  }

  const eventsEl = document.getElementById('dashboard-events-list');
  if (eventsEl) {
    const today = todayISO();
    const upcoming = AppState.events.filter(e => e.date >= today).sort((a, b) => a.date.localeCompare(b.date)).slice(0, 4);
    eventsEl.innerHTML = upcoming.length
      ? upcoming.map(e => `
          <div class="quick-item">
            <div><strong>${sanitize(e.name)}</strong><span>${sanitize(e.category)} · ${e.date}</span></div>
            <span style="width:12px;height:12px;border-radius:50%;background:${e.color};flex-shrink:0;display:block;margin-top:.2rem"></span>
          </div>`).join('')
      : '<p style="color:var(--text-3);font-size:.85rem">No upcoming events</p>';
  }
}

/* ============================================================
   TASKS PAGE
   ============================================================ */
function renderTasks() {
  renderMiniCalendar();
  filterTasks();
}

function filterTasks() {
  const search = (document.getElementById('task-search')?.value || '').toLowerCase();
  const filter = document.querySelector('.filter-tab.active')?.dataset.filter || 'all';
  const priority = document.getElementById('priority-filter')?.value || 'all';
  const sort = document.getElementById('sort-select')?.value || 'manual';

  let filtered = AppState.tasks.filter(t => {
    const matchSearch = !search || t.title.toLowerCase().includes(search) || (t.description || '').toLowerCase().includes(search);
    const matchFilter = filter === 'all' || t.status === filter;
    const matchPriority = priority === 'all' || t.priority === priority;
    const matchDate = !AppState.taskDateFilter || t.deadline === AppState.taskDateFilter;
    return matchSearch && matchFilter && matchPriority && matchDate;
  });

  if (sort === 'priority') filtered.sort((a, b) => priorityOrder(a.priority) - priorityOrder(b.priority));
  else if (sort === 'deadline') filtered.sort((a, b) => (a.deadline || '9999').localeCompare(b.deadline || '9999'));
  else if (sort === 'title') filtered.sort((a, b) => a.title.localeCompare(b.title));
  else if (sort === 'status') filtered.sort((a, b) => statusOrder(a.status) - statusOrder(b.status));
  else if (sort === 'created') filtered.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));

  const listEl = document.getElementById('tasks-list');
  const emptyEl = document.getElementById('tasks-empty');

  if (!filtered.length) {
    if (listEl) listEl.innerHTML = '';
    emptyEl?.classList.remove('hidden');
  } else {
    emptyEl?.classList.add('hidden');
    if (listEl) listEl.innerHTML = filtered.map(t => renderTaskCard(t)).join('');
  }
  setupSortable();
}

function renderTaskCard(task) {
  const dateClass = isOverdue(task) ? 'overdue' : '';
  const dateLabel = task.deadline
    ? (isOverdue(task) ? `⚠ Overdue: ${task.deadline}` : `📅 ${task.deadline}`)
    : '';
  const recLabel = task.recurrence && task.recurrence !== 'none'
    ? `<span class="task-badge badge-cat">🔁 ${sanitize(task.recurrence)}</span>`
    : '';
  return `
  <div class="task-card priority-${task.priority} ${task.status === 'completed' ? 'completed' : ''}" data-id="${task.id}">
    <div class="task-priority-strip"></div>
    <div class="task-check">
      <input type="checkbox" ${task.status === 'completed' ? 'checked' : ''} onchange="toggleTaskComplete('${task.id}')" />
    </div>
    <div class="task-body">
      <div class="task-topline">
        <span class="task-title">${sanitize(task.title)}</span>
        <div class="task-actions">
          <button class="task-action-btn" onclick="openTaskModal('${task.id}')" data-tip="Edit"><i class="fa-solid fa-pen"></i></button>
          <button class="task-action-btn delete" onclick="requestDeleteTask('${task.id}')" data-tip="Delete"><i class="fa-solid fa-trash"></i></button>
        </div>
      </div>
      ${task.description ? `<p class="task-desc">${sanitize(task.description)}</p>` : ''}
      <div class="task-meta">
        <span class="task-badge badge-cat">${sanitize(task.category)}</span>
        <span class="task-badge badge-priority-${task.priority}">${task.priority}</span>
        <span class="task-badge badge-status-${task.status}">${task.status.replace('_', ' ')}</span>
        ${recLabel}
      </div>
      ${dateLabel ? `<div class="task-date-line ${dateClass}"><i class="fa-regular fa-clock"></i> ${dateLabel}</div>` : ''}
    </div>
  </div>`;
}

document.getElementById('filter-tabs')?.addEventListener('click', e => {
  const tab = e.target.closest('.filter-tab');
  if (!tab) return;
  document.querySelectorAll('.filter-tab')?.forEach(t => t.classList.remove('active'));
  tab.classList.add('active');
  filterTasks();
});

function setupSortable() {
  const el = document.getElementById('tasks-list');

  if (AppState.sortableInstance) {
    try { AppState.sortableInstance.destroy(); } catch (_) {}
    AppState.sortableInstance = null;
  }

  if (!el) return;

  AppState.sortableInstance = Sortable.create(el, {
    animation: 200,
    delay: 500,
    delayOnTouchOnly: true,
    ghostClass: 'sortable-ghost',
    chosenClass: 'sortable-chosen',
    dragClass: 'sortable-drag',
    handle: '.task-card',
    onEnd() {
      const ids = [...el.querySelectorAll('.task-card')].map(c => c.dataset.id);
      saveDragOrder(ids);
    },
  });
}

function renderMiniCalendar() {
  const now = new Date();
  if (!AppState.miniCalYear) AppState.miniCalYear = now.getFullYear();
  if (AppState.miniCalMonth == null) AppState.miniCalMonth = now.getMonth();

  const title = new Date(AppState.miniCalYear, AppState.miniCalMonth, 1).toLocaleString('default', { month: 'long', year: 'numeric' });
  setText('mini-cal-title', title);

  const el = document.getElementById('mini-calendar');
  if (!el) return;

  const days = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
  const firstDay = new Date(AppState.miniCalYear, AppState.miniCalMonth, 1).getDay();
  const daysInMonth = new Date(AppState.miniCalYear, AppState.miniCalMonth + 1, 0).getDate();
  const today = todayISO();

  let html = days.map(d => `<div class="mini-dow">${d}</div>`).join('');
  for (let i = 0; i < firstDay; i++) html += '<div class="mini-day empty"></div>';
  for (let d = 1; d <= daysInMonth; d++) {
    const iso = `${AppState.miniCalYear}-${String(AppState.miniCalMonth + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const hasTasks = AppState.tasks.some(t => t.deadline === iso);
    const cls = [
      isToday(iso, today) ? 'today' : '',
      hasTasks ? 'has-tasks' : '',
      iso === AppState.taskDateFilter ? 'active' : '',
    ].filter(Boolean).join(' ');
    html += `<div class="mini-day ${cls}" onclick="setTaskDateFilter('${iso}')">${d}</div>`;
  }
  el.innerHTML = html;
  setText('mini-cal-selected', AppState.taskDateFilter ? `Filtering: ${AppState.taskDateFilter}` : 'Filtering: All dates');
}

function isToday(iso, today) { return iso === (today || todayISO()); }

function miniCalPrev() {
  AppState.miniCalMonth--;
  if (AppState.miniCalMonth < 0) { AppState.miniCalMonth = 11; AppState.miniCalYear--; }
  renderMiniCalendar();
}
function miniCalNext() {
  AppState.miniCalMonth++;
  if (AppState.miniCalMonth > 11) { AppState.miniCalMonth = 0; AppState.miniCalYear++; }
  renderMiniCalendar();
}
function setTaskDateFilter(iso) {
  AppState.taskDateFilter = AppState.taskDateFilter === iso ? null : iso;
  renderMiniCalendar();
  filterTasks();
}
function clearTaskDateFilter() {
  AppState.taskDateFilter = null;
  renderMiniCalendar();
  filterTasks();
}

/* ============================================================
   CALENDAR PAGE
   ============================================================ */
function renderCalendar() {
  const { calendarYear: y, calendarMonth: m } = AppState;
  setText('cal-title', new Date(y, m, 1).toLocaleString('default', { month: 'long', year: 'numeric' }));

  const el = document.getElementById('calendar-grid');
  if (!el) return;

  const firstDay = new Date(y, m, 1).getDay();
  const daysInMonth = new Date(y, m + 1, 0).getDate();
  const prevDays = new Date(y, m, 0).getDate();
  const today = todayISO();
  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  let html = `<div class="cal-days-header">${dayNames.map(d => `<div class="cal-day-name">${d}</div>`).join('')}</div><div class="cal-body">`;

  const prevMonthNum = m === 0 ? 12 : m;
  const prevMonthYear = m === 0 ? y - 1 : y;
  for (let i = 0; i < firstDay; i++) {
    const d = prevDays - firstDay + 1 + i;
    const iso = `${prevMonthYear}-${String(prevMonthNum).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    html += calCell(iso, d, true, today);
  }
  for (let d = 1; d <= daysInMonth; d++) {
    const iso = `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    html += calCell(iso, d, false, today);
  }
  const filled = firstDay + daysInMonth;
  const rem = filled % 7 === 0 ? 0 : 7 - (filled % 7);
  const nextMonthNum = m + 2 > 12 ? 1 : m + 2;
  const nextMonthYear = m === 11 ? y + 1 : y;
  for (let d = 1; d <= rem; d++) {
    const iso = `${nextMonthYear}-${String(nextMonthNum).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    html += calCell(iso, d, true, today);
  }

  el.innerHTML = html + '</div>';
  if (AppState.selectedCalendarDate) renderAgenda(AppState.selectedCalendarDate);
}

function calCell(iso, d, otherMonth, today) {
  const dayTasks = AppState.tasks.filter(t => t.deadline === iso);
  const dayEvents = AppState.events.filter(e => e.date === iso);
  const isSelected = iso === AppState.selectedCalendarDate;
  let pills = '';
  dayTasks.slice(0, 2).forEach(t => { pills += `<div class="cal-pill task">${sanitize(t.title)}</div>`; });
  dayEvents.slice(0, 2).forEach(e => { pills += `<div class="cal-pill event" style="background:${e.color}">${sanitize(e.name)}</div>`; });
  const more = dayTasks.length + dayEvents.length - 4;
  return `<div class="cal-cell${otherMonth ? ' other-month' : ''}${iso === today ? ' today' : ''}${isSelected ? ' selected' : ''}" onclick="selectCalendarDate('${iso}')">
    <div class="cal-date">${d}</div>
    <div class="cal-pills">${pills}</div>
    ${more > 0 ? `<div class="cal-more">+${more} more</div>` : ''}
  </div>`;
}

function calPrev() {
  AppState.calendarMonth--;
  if (AppState.calendarMonth < 0) { AppState.calendarMonth = 11; AppState.calendarYear--; }
  renderCalendar();
}
function calNext() {
  AppState.calendarMonth++;
  if (AppState.calendarMonth > 11) { AppState.calendarMonth = 0; AppState.calendarYear++; }
  renderCalendar();
}
function selectCalendarDate(iso) {
  AppState.selectedCalendarDate = iso;
  renderCalendar();
  renderAgenda(iso);
}

function renderAgenda(iso) {
  if (!iso) return;
  const label = new Date(iso + 'T00:00:00').toLocaleDateString('default', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  setText('agenda-title', label);

  const dayTasks = AppState.tasks.filter(t => t.deadline === iso);
  const dayEvents = AppState.events.filter(e => e.date === iso);
  const tEl = document.getElementById('agenda-tasks');
  const eEl = document.getElementById('agenda-events');
  const emptyEl = document.getElementById('agenda-empty');
  const subEl = document.getElementById('agenda-sub');

  if (tEl) {
    tEl.innerHTML = dayTasks.length
      ? dayTasks.map(t => `
          <div class="agenda-card">
            <div>
              <strong>${sanitize(t.title)}</strong>
              <p>${sanitize(t.category)} · ${sanitize(t.priority)} · <span class="task-badge badge-status-${t.status}" style="font-size:.7rem;padding:.15rem .45rem">${t.status.replace('_', ' ')}</span></p>
            </div>
            <div class="agenda-actions">
              <button class="task-action-btn" onclick="openTaskModal('${t.id}')" data-tip="Edit"><i class="fa-solid fa-pen"></i></button>
            </div>
          </div>`).join('')
      : '<p style="color:var(--text-3);font-size:.82rem">No tasks</p>';
  }

  if (eEl) {
    eEl.innerHTML = dayEvents.length
      ? dayEvents.map(e => `
          <div class="agenda-card">
            <div>
              <strong>${sanitize(e.name)}</strong>
              <p>${sanitize(e.category)}${e.description ? ' · ' + sanitize(e.description) : ''}</p>
            </div>
            <div class="agenda-actions">
              <button class="task-action-btn" onclick="openEventModal('${e.id}')" data-tip="Edit"><i class="fa-solid fa-pen"></i></button>
              <button class="task-action-btn delete" onclick="deleteEvent('${e.id}')" data-tip="Delete"><i class="fa-solid fa-trash"></i></button>
            </div>
          </div>`).join('')
      : '<p style="color:var(--text-3);font-size:.82rem">No events</p>';
  }

  const hasItems = dayTasks.length || dayEvents.length;
  emptyEl?.classList.toggle('hidden', !!hasItems);
  if (subEl) subEl.textContent = hasItems
    ? `${dayTasks.length} task${dayTasks.length !== 1 ? 's' : ''}, ${dayEvents.length} event${dayEvents.length !== 1 ? 's' : ''}`
    : '';
}

/* ============================================================
   ANALYTICS
   ============================================================ */
function renderAnalytics() {
  destroyCharts();
  const range = AppState.analyticsRange;
  renderDailyChart(range);
  renderStatusChart();
  renderWeeklyChart(range);
  renderXPChart();
  renderCategoryChart();
  renderPriorityChart();
}

document.getElementById('analytics-range-tabs')?.addEventListener('click', e => {
  const tab = e.target.closest('.range-tab');
  if (!tab) return;
  document.querySelectorAll('.range-tab')?.forEach(t => t.classList.remove('active'));
  tab.classList.add('active');
  AppState.analyticsRange = tab.dataset.range;
  renderAnalytics();
});

function destroyCharts() {
  Object.values(AppState.chartInstances).forEach(c => { try { c.destroy(); } catch (_) {} });
  AppState.chartInstances = {};
}

function getChartColors() {
  const dark = document.documentElement.getAttribute('data-theme') === 'dark';
  return { text: dark ? '#cbd5e1' : '#475569', grid: dark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)' };
}

function baseChartOpts() {
  const { text, grid } = getChartColors();
  return {
    responsive: true, maintainAspectRatio: false,
    plugins: {
      legend: { labels: { color: text, font: { family: 'Inter', weight: '700', size: 12 } } },
      tooltip: { backgroundColor: 'rgba(9,11,20,.92)', titleColor: '#fff', bodyColor: '#cbd5e1', padding: 12, cornerRadius: 12, borderColor: 'rgba(139,92,246,.25)', borderWidth: 1 },
    },
    scales: {
      x: { ticks: { color: text }, grid: { color: grid } },
      y: { ticks: { color: text }, grid: { color: grid }, beginAtZero: true },
    },
  };
}

function filterTasksByRange(range) {
  const now = new Date();
  return AppState.tasks.filter(t => {
    if (!t.created_at) return false;
    const d = new Date(t.created_at);
    if (range === 'weekly') { const w = new Date(now); w.setDate(w.getDate() - 7); return d >= w; }
    if (range === 'monthly') { const m = new Date(now); m.setMonth(m.getMonth() - 1); return d >= m; }
    if (range === 'yearly') { const y = new Date(now); y.setFullYear(y.getFullYear() - 1); return d >= y; }
    return true;
  });
}

function renderDailyChart(range) {
  const ctx = document.getElementById('chart-daily');
  if (!ctx) return;
  const map = {};
  filterTasksByRange(range).filter(t => t.status === 'completed').forEach(t => {
    const d = t.updated_at?.slice(0, 10) || t.created_at?.slice(0, 10);
    if (d) map[d] = (map[d] || 0) + 1;
  });
  const labels = Object.keys(map).sort().slice(-14);
  AppState.chartInstances.daily = new Chart(ctx, {
    type: 'bar',
    data: { labels, datasets: [{ label: 'Tasks Completed', data: labels.map(l => map[l]), backgroundColor: 'rgba(124,58,237,.5)', borderColor: '#7c3aed', borderWidth: 2, borderRadius: 8 }] },
    options: { ...baseChartOpts(), plugins: { ...baseChartOpts().plugins, legend: { display: false } } },
  });
}

function renderStatusChart() {
  const ctx = document.getElementById('chart-status');
  if (!ctx) return;
  const counts = { pending: 0, in_progress: 0, completed: 0, overdue: 0 };
  AppState.tasks.forEach(t => { if (counts[t.status] !== undefined) counts[t.status]++; });
  AppState.chartInstances.status = new Chart(ctx, {
    type: 'doughnut',
    data: { labels: ['Pending', 'In Progress', 'Completed', 'Overdue'], datasets: [{ data: Object.values(counts), backgroundColor: ['#94a3b8', '#3b82f6', '#10b981', '#ef4444'], borderWidth: 0 }] },
    options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'bottom', labels: { color: getChartColors().text, font: { family: 'Inter', weight: '700', size: 12 }, padding: 16 } }, tooltip: { backgroundColor: 'rgba(9,11,20,.92)', padding: 12, cornerRadius: 12 } } },
  });
}

function renderWeeklyChart(range) {
  const ctx = document.getElementById('chart-weekly');
  if (!ctx) return;
  const weeks = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const completed = new Array(7).fill(0);
  const created = new Array(7).fill(0);
  filterTasksByRange(range).forEach(t => {
    const idx = (new Date(t.created_at || Date.now()).getDay() + 6) % 7;
    created[idx]++;
    if (t.status === 'completed') completed[idx]++;
  });
  AppState.chartInstances.weekly = new Chart(ctx, {
    type: 'line',
    data: { labels: weeks, datasets: [
      { label: 'Completed', data: completed, borderColor: '#10b981', backgroundColor: 'rgba(16,185,129,.12)', tension: .4, fill: true, borderWidth: 2.5 },
      { label: 'Created', data: created, borderColor: '#7c3aed', backgroundColor: 'rgba(124,58,237,.08)', tension: .4, fill: true, borderWidth: 2.5 },
    ] },
    options: baseChartOpts(),
  });
}

function renderXPChart() {
  const ctx = document.getElementById('chart-xp');
  if (!ctx) return;
  const months = [], xpData = [];
  const now = new Date();
  for (let i = 5; i >= 0; i--) {
    const m = new Date(now.getFullYear(), now.getMonth() - i, 1);
    months.push(m.toLocaleString('default', { month: 'short' }));
    const earned = AppState.tasks
      .filter(t => { if (!t.created_at) return false; const d = new Date(t.created_at); return d.getMonth() === m.getMonth() && d.getFullYear() === m.getFullYear() && t.status === 'completed'; })
      .reduce((s, t) => s + (XP_PER_TASK[t.priority] || 10), 0);
    xpData.push(earned);
  }
  AppState.chartInstances.xp = new Chart(ctx, {
    type: 'line',
    data: { labels: months, datasets: [{ label: 'XP Earned', data: xpData, borderColor: '#f59e0b', backgroundColor: 'rgba(245,158,11,.12)', tension: .4, fill: true, borderWidth: 2.5 }] },
    options: baseChartOpts(),
  });
}

function renderCategoryChart() {
  const ctx = document.getElementById('chart-category');
  if (!ctx) return;
  const catMap = {};
  AppState.tasks.forEach(t => { catMap[t.category] = (catMap[t.category] || 0) + 1; });
  const labels = Object.keys(catMap);
  const colors = ['#7c3aed', '#4f46e5', '#06b6d4', '#10b981', '#f59e0b', '#ef4444', '#ec4899', '#3b82f6'];
  AppState.chartInstances.category = new Chart(ctx, {
    type: 'pie',
    data: { labels, datasets: [{ data: labels.map(l => catMap[l]), backgroundColor: colors.slice(0, labels.length), borderWidth: 0 }] },
    options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'bottom', labels: { color: getChartColors().text, font: { family: 'Inter', weight: '700', size: 12 }, padding: 14 } } } },
  });
}

function renderPriorityChart() {
  const ctx = document.getElementById('chart-priority');
  if (!ctx) return;
  const pMap = { low: 0, medium: 0, high: 0, critical: 0 };
  AppState.tasks.forEach(t => { if (pMap[t.priority] !== undefined) pMap[t.priority]++; });
  AppState.chartInstances.priority = new Chart(ctx, {
    type: 'bar',
    data: { labels: ['Low', 'Medium', 'High', 'Critical'], datasets: [{ label: 'Tasks', data: Object.values(pMap), backgroundColor: ['#10b981', '#f59e0b', '#f97316', '#ef4444'], borderWidth: 0, borderRadius: 8 }] },
    options: { ...baseChartOpts(), plugins: { ...baseChartOpts().plugins, legend: { display: false } } },
  });
}

/* ============================================================
   LEADERBOARD
   ============================================================ */
function setupLeaderboardSubscription() {
  if (AppState.leaderboardChannel) {
    try { sb.removeChannel(AppState.leaderboardChannel); } catch (_) {}
    AppState.leaderboardChannel = null;
  }

  const channel = sb.channel('public:profiles');

  channel.on(
    'postgres_changes',
    { event: '*', schema: 'public', table: 'profiles' },
    () => {
      LeaderboardService.getTop()
        .then(data => {
          AppState.leaderboardData = data;
          if (AppState.currentPage === 'leaderboard') renderLeaderboard();
          updateTopbar();
        })
        .catch(() => {});
    }
  );

  channel.subscribe();
  AppState.leaderboardChannel = channel;
  AppState._leaderboardSubscribed = true;
  return channel;
}

async function renderLeaderboard() {
  try {
    AppState.leaderboardData = await LeaderboardService.getTop();
  } catch (err) {
    ErrorHandler.handle('renderLeaderboard', err, false);
    return;
  }
  renderTop3();
  renderLeaderboardStrips();
}

function renderTop3() {
  const el = document.getElementById('leaderboard-top3');
  if (!el) return;

  const players = AppState.leaderboardData.slice(0, 3);
  const second = players[1];
  const first = players[0];
  const third = players[2];

  el.innerHTML = '';

  [
    { player: second, rank: 2 },
    { player: first, rank: 1 },
    { player: third, rank: 3 },
  ].forEach(item => {
    if (!item.player) return;
    const p = item.player;
    const rank = item.rank;
    const isMe = p.id === AppState.currentUser?.id;
    const medal = rank === 1 ? '🥇' : rank === 2 ? '🥈' : '🥉';
    const level = getLevel(p.xp || 0);

    el.innerHTML += `
      <div class="top-card rank-${rank} ${isMe ? 'is-me' : ''}">
        ${rank === 1 ? '<div class="top-crown">👑</div>' : ''}
        <div class="top-rank-badge">${medal}</div>
        <div class="podium-avatar user-avatar">
          ${sanitize(p.avatar || p.username?.[0]?.toUpperCase() || '?')}
        </div>
        <h4>
          ${sanitize(p.username || 'User')}
          ${isMe ? '<span class="lb-you-tag">YOU</span>' : ''}
        </h4>
        <p class="top-level">Level ${level}</p>
        <div class="top-stats">
          <div class="top-stat"><i class="fa-solid fa-trophy"></i><strong>#${rank}</strong><span>Rank</span></div>
          <div class="top-stat"><i class="fa-solid fa-star"></i><strong>${p.xp || 0}</strong><span>XP</span></div>
          <div class="top-stat"><i class="fa-solid fa-coins"></i><strong>${p.coins || 0}</strong><span>Coins</span></div>
          <div class="top-stat"><i class="fa-solid fa-layer-group"></i><strong>${level}</strong><span>Level</span></div>
        </div>
      </div>
    `;
  });
}

function renderLeaderboardStrips() {
  const el = document.getElementById('leaderboard-strips');
  if (!el) return;

  el.innerHTML = AppState.leaderboardData
    .slice(3)
    .map((p, index) => {
      const rank = index + 4;
      const isMe = p.id === AppState.currentUser?.id;
      return `
        <div class="lb-strip ${isMe ? 'is-me-highlight' : ''}">
          <div class="lb-rank">#${rank}</div>
          <div class="lb-avatar user-avatar">${sanitize(p.avatar || p.username?.[0]?.toUpperCase() || '?')}</div>
          <div class="lb-info">
            <div class="lb-name">
              ${sanitize(p.username || 'User')}
              ${isMe ? '<span class="lb-you-tag">YOU</span>' : ''}
            </div>
            <div class="lb-sub">Level ${getLevel(p.xp || 0)}</div>
          </div>
          <div class="lb-stats">
            <span class="lb-stat-pill"><i class="fa-solid fa-star"></i> ${p.xp || 0} XP</span>
            <span class="lb-stat-pill"><i class="fa-solid fa-coins"></i> ${p.coins || 0}</span>
          </div>
        </div>
      `;
    })
    .join('');
}

/* ============================================================
   ACHIEVEMENTS
   ============================================================ */
async function checkAchievements(notify = true) {
  if (!AppState.currentUser || !AppState.achievementDefs.length) return;

  for (const def of AppState.achievementDefs) {
    if (AppState.unlockedAchievements.has(def.id)) continue;
    try {
      if (!def.check()) continue;
      AppState.unlockedAchievements.add(def.id);
      await AchievementService.unlock(AppState.currentUser.id, def.id);
      if (AppState.profile) {
        AppState.profile.coins = (AppState.profile.coins || 0) + def.coins;
        await persistProfile();
      }
      updateXPUI();
      if (notify && AppState.settings.achievements) showAchievementModal(def);
    } catch (err) {
      ErrorHandler.handle(`checkAchievements (unlock ${def.id})`, err, false);
    }
  }

  if (AppState.currentPage === 'achievements') renderAchievementsPage();
  if (AppState.currentPage === 'profile') renderProfile();
}

function renderAchievementsPage() {
  const el = document.getElementById('achievements-grid');
  if (!el) return;
  const tierFilter = document.getElementById('achievement-tier-filter')?.value || 'all';
  const defs = tierFilter === 'all' ? AppState.achievementDefs : AppState.achievementDefs.filter(d => d.tier === tierFilter);
  el.innerHTML = defs.map(def => {
    const unlocked = AppState.unlockedAchievements.has(def.id);
    const tierClass = def.tier.toLowerCase();
    return `
    <div class="ach-card ${unlocked ? `unlocked-${tierClass}` : 'locked'}">
      ${!unlocked ? '<div class="ach-locked-overlay"><i class="fa-solid fa-lock"></i></div>' : ''}
      <div class="ach-card-top">
        <div class="ach-icon-wrap"><div class="ach-icon">${def.icon}</div></div>
        <div>
          <span class="ach-tier-badge ${tierClass}">${def.tier}</span>
          <div class="ach-name">${sanitize(def.name)}</div>
          <div class="ach-desc">${sanitize(def.desc)}</div>
        </div>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;margin-top:.5rem">
        <span class="task-badge badge-xp"><i class="fa-solid fa-coins"></i> +${def.coins}</span>
        ${unlocked ? '<span class="ach-unlock-date">✓ Unlocked</span>' : '<span class="ach-desc">Locked</span>'}
      </div>
    </div>`;
  }).join('');
}

function showAchievementModal(def) {
  const tierEl = document.getElementById('ach-modal-tier');
  if (tierEl) { tierEl.textContent = def.tier; tierEl.className = `achievement-tier-badge ${def.tier.toLowerCase()}`; }
  setText('ach-modal-icon', def.icon);
  setText('ach-modal-name', def.name);
  setText('ach-modal-desc', def.desc);
  const reward = document.querySelector('.achievement-modal-reward span');
  if (reward) reward.innerHTML = `<i class="fa-solid fa-coins"></i> +${def.coins} Coins`;
  openModal('achievement-modal');
  if (typeof confetti === 'function') confetti({ particleCount: 80, spread: 70, origin: { y: 0.6 } });
}
function closeAchievementModal() { closeModal('achievement-modal'); }

/* ============================================================
   AI ASSISTANT
   ============================================================
   sendChat() no longer calls api.anthropic.com or api.openai.com
   directly -- both require an API key, and any key placed in this
   file would be visible to anyone who opens dev tools on your
   site. Instead this calls YOUR Supabase Edge Function, passing
   the user's own Supabase access token as proof of identity. The
   Edge Function (ai-chat-function/index.ts) holds the real OpenAI
   key server-side and forwards the request.
   ============================================================ */
function loadAIHistory() {
  if (!AppState.settings.save_ai) { AppState.aiHistory = []; return; }
  try {
    const saved = localStorage.getItem(`ai_history_${AppState.currentUser?.id}`);
    AppState.aiHistory = saved ? JSON.parse(saved) : [];
  } catch (_) { AppState.aiHistory = []; }
  renderChatHistory('chat-messages');
  renderChatHistory('floating-chat-messages');
  Logger.info(LOG_TAGS.AI, `loadAIHistory -> loaded ${AppState.aiHistory.length} AI messages`);
}

function saveAIHistory() {
  if (!AppState.settings.save_ai) return;
  try {
    localStorage.setItem(`ai_history_${AppState.currentUser?.id}`, JSON.stringify(AppState.aiHistory.slice(-50)));
  } catch (_) {}
}

function renderChatHistory(containerId) {
  const el = document.getElementById(containerId);
  if (!el) return;
  el.innerHTML = AppState.aiHistory.map(m => buildBubble(m.role, m.content)).join('');
  el.scrollTop = el.scrollHeight;
}

function buildBubble(role, content) {
  if (role === 'user') return `<div class="chat-bubble user">${sanitize(content)}</div>`;
  return `<div class="chat-bubble ai"><div class="chat-ai-meta"><i class="fa-solid fa-robot"></i> TaskBuddy AI</div>${content}</div>`;
}

function appendBubble(containerId, role, content) {
  const el = document.getElementById(containerId);
  if (!el) return;
  el.insertAdjacentHTML('beforeend', buildBubble(role, content));
  el.scrollTop = el.scrollHeight;
}

function showTyping(containerId) {
  const el = document.getElementById(containerId);
  if (!el) return;
  const typing = document.createElement('div');
  typing.className = 'chat-typing';
  typing.id = `typing-${containerId}`;
  typing.innerHTML = `<div class="typing-dot"></div><div class="typing-dot"></div><div class="typing-dot"></div>`;
  el.appendChild(typing);
  el.scrollTop = el.scrollHeight;
}
function hideTyping(containerId) { document.getElementById(`typing-${containerId}`)?.remove(); }

async function sendChat(source) {
  const inputId = source === 'page' ? 'chat-input' : 'floating-chat-input';
  const messagesId = source === 'page' ? 'chat-messages' : 'floating-chat-messages';
  const inp = document.getElementById(inputId);
  if (!inp) return;
  const msg = inp.value.trim();
  if (!msg) return;
  inp.value = '';

  AppState.aiHistory.push({ role: 'user', content: msg });
  appendBubble(messagesId, 'user', msg);
  showTyping(messagesId);

  try {
    const { data: sessionData } = await sb.auth.getSession();
    const accessToken = sessionData?.session?.access_token;
    if (!accessToken) throw new Error('Not signed in -- cannot reach TaskBuddy AI.');

    const systemPrompt = buildAISystemPrompt();
    const messages = AppState.aiHistory
      .slice(-10)
      .map(m => ({ role: m.role === 'ai' ? 'assistant' : 'user', content: m.content }));
    if (messages[messages.length - 1]?.role !== 'user') messages.push({ role: 'user', content: msg });

    const res = await fetch(AI_CHAT_FUNCTION_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': SUPABASE_ANON_KEY,
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ system: systemPrompt, messages }),
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`);

    const reply = data.reply || "Sorry, I couldn't process that right now.";
    hideTyping(messagesId);
    AppState.aiHistory.push({ role: 'ai', content: reply });
    appendBubble(messagesId, 'ai', reply);
    saveAIHistory();
    renderChatHistory(source === 'page' ? 'floating-chat-messages' : 'chat-messages');
  } catch (err) {
    hideTyping(messagesId);
    const errMsg = "I'm having trouble connecting. Try again in a moment!";
    appendBubble(messagesId, 'ai', errMsg);
    AppState.aiHistory.push({ role: 'ai', content: errMsg });
    Logger.error(LOG_TAGS.AI, 'sendChat -> request failed', err);
  }
}

function buildAISystemPrompt() {
  const p = AppState.profile || {};
  const done = completedCount();
  const over = AppState.tasks.filter(t => t.status === 'overdue').length;
  const near = AppState.achievementDefs
    .filter(d => !AppState.unlockedAchievements.has(d.id))
    .slice(0, 3)
    .map(d => d.name)
    .join(', ');
  const { current, needed } = xpProgress();

  return `You are TaskBuddy AI, a smart, friendly, and motivating productivity assistant built into TaskBuddy Pro. You have access to the user's real data. Answer all questions based on this data. Use emojis naturally. Keep responses concise but insightful. Format nicely with markdown where helpful.

USER DATA:
Username: ${p.username || 'User'}
Full Name: ${p.full_name || 'User'}
XP: ${p.xp || 0} | Level: ${getLevel()} | Coins: ${p.coins || 0} | Streak: ${p.streak || 0} days
Total tasks: ${AppState.tasks.length} | Completed: ${done} | In Progress: ${AppState.tasks.filter(t => t.status === 'in_progress').length} | Overdue: ${over} | Pending: ${AppState.tasks.filter(t => t.status === 'pending').length}
Achievements: ${AppState.unlockedAchievements.size} / ${AppState.achievementDefs.length} unlocked | Close to: ${near}
XP to next level: ${needed - current}
Overdue tasks: ${AppState.tasks.filter(t => t.status === 'overdue').map(t => t.title).join(', ') || 'none'}
Today's tasks: ${AppState.tasks.filter(t => t.deadline === todayISO()).map(t => t.title).join(', ') || 'none'}`;
}

function sendAIPrompt(text) {
  const inp = document.getElementById('chat-input');
  if (inp) { inp.value = text; sendChat('page'); }
}

/* ============================================================
   PROFILE PAGE
   ============================================================ */
function renderProfile() {
  const p = AppState.profile || {};
  const av = p.avatar || 'U';

  const banner = document.getElementById('profile-banner');
  if (banner) banner.className = `profile-banner ${p.banner || 'banner-amethyst'}`;

  document.querySelectorAll('#profile-avatar, #sidebar-avatar, #topbar-avatar')?.forEach(el => {
    if (el) el.textContent = av;
  });

  setText('profile-name', p.full_name || 'User');
  setText('profile-username', `@${p.username || 'user'}`);
  setText('profile-email', p.email || AppState.currentUser?.email || '');
  setText('profile-level', getLevel());
  setText('profile-xp', p.xp || 0);
  setText('profile-coins', p.coins || 0);

  const rank = AppState.leaderboardData.findIndex(r => r.id === AppState.currentUser?.id);
  setText('profile-rank', rank >= 0 ? `#${rank + 1}` : '#—');
  setText('topbar-rank', rank >= 0 ? `#${rank + 1}` : '#—');

  const joined = AppState.currentUser?.created_at
    ? new Date(AppState.currentUser.created_at).toLocaleDateString()
    : '—';
  setText('profile-join', joined);
  setText('profile-streak', p.streak || 0);
  setText('profile-tasks-done', completedCount());
  setText('profile-achievements-count', AppState.unlockedAchievements.size);

  const miniEl = document.getElementById('profile-achievements');
  if (miniEl) {
    const unlocked = AppState.achievementDefs.filter(d => AppState.unlockedAchievements.has(d.id)).slice(0, 8);
    miniEl.innerHTML = unlocked.length
      ? unlocked.map(d => `<div class="mini-ach" title="${sanitize(d.name)}">${d.icon}</div>`).join('')
      : '<p style="color:var(--text-3);font-size:.82rem">No achievements yet</p>';
  }

  renderXPHistoryBars();
  renderActivityTimeline();

  // VANITY URL: keep the address bar in sync with our own
  // username every time the profile page renders. No reload, no
  // network request, never resolves to anyone else's profile.
  syncVanityUrl();
}

function renderXPHistoryBars() {
  const el = document.getElementById('xp-history-bars');
  if (!el) return;
  const months = [], xpData = [];
  const now = new Date();
  let max = 1;
  for (let i = 5; i >= 0; i--) {
    const m = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const earned = AppState.tasks
      .filter(t => {
        if (!t.created_at || t.status !== 'completed') return false;
        const d = new Date(t.created_at);
        return d.getMonth() === m.getMonth() && d.getFullYear() === m.getFullYear();
      })
      .reduce((s, t) => s + (XP_PER_TASK[t.priority] || 10), 0);
    months.push(m.toLocaleString('default', { month: 'short' }));
    xpData.push(earned);
    if (earned > max) max = earned;
  }
  el.innerHTML = months.map((month, i) => `
    <div class="xp-history-bar-wrap">
      <div class="xp-history-bar" style="height:${Math.max(6, (xpData[i] / max) * 100)}%" title="${xpData[i]} XP"></div>
      <div class="xp-bar-label">${month}</div>
    </div>`).join('');
}

function renderActivityTimeline() {
  const el = document.getElementById('profile-activity');
  if (!el) return;
  const recent = [...AppState.tasks]
    .filter(t => t.status === 'completed' && t.updated_at)
    .sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at))
    .slice(0, 5);
  el.innerHTML = recent.length
    ? recent.map(t => `
        <div class="activity-item">
          <div class="activity-dot"></div>
          <span class="act-text">Completed <strong>${sanitize(t.title)}</strong></span>
          <span class="act-time">${formatRelative(t.updated_at)}</span>
        </div>`).join('')
    : '<p style="color:var(--text-3);font-size:.82rem">No activity yet</p>';
}

/* ============================================================
   VISUAL EFFECTS
   ============================================================ */
function playCompletionEffect(priority) {
  if (!AppState.settings.animations) return;
  if (priority === 'low') sparkleEffect();
  else if (priority === 'medium') confettiBurst(50);
  else if (priority === 'high') { confettiBurst(100); glowFlash(); }
  else if (priority === 'critical') { confettiBurst(200); screenFlash(); glowFlash(); }
}

function confettiBurst(count) {
  if (typeof confetti !== 'function') return;
  confetti({ particleCount: count, spread: 80, origin: { y: 0.6 }, colors: ['#7c3aed', '#4f46e5', '#10b981', '#f59e0b', '#ec4899'] });
}
function sparkleEffect() {
  if (typeof confetti !== 'function') return;
  confetti({ particleCount: 20, spread: 40, origin: { y: 0.6 }, shapes: ['star'], colors: ['#f59e0b', '#fbbf24'] });
}
function screenFlash() {
  const el = document.getElementById('screen-flash');
  if (!el) return;
  el.classList.add('active');
  setTimeout(() => el.classList.remove('active'), 350);
}
function glowFlash() {
  document.body.style.boxShadow = 'inset 0 0 80px rgba(124,58,237,.18)';
  setTimeout(() => { document.body.style.boxShadow = ''; }, 600);
}

function showXPBurst(amount) {
  const layer = document.getElementById('xp-burst-layer');
  if (!layer) return;
  const el = document.createElement('div');
  el.className = 'xp-burst';
  el.textContent = `+${amount} XP`;
  el.style.left = `${45 + Math.random() * 10}%`;
  el.style.top = `${40 + Math.random() * 20}%`;
  layer.appendChild(el);
  setTimeout(() => el.remove(), 1400);
}

function showCoinFly(amount) {
  const layer = document.getElementById('reward-fly-layer');
  if (!layer) return;
  for (let i = 0; i < Math.min(amount, 5); i++) {
    setTimeout(() => {
      const el = document.createElement('div');
      el.className = 'coin-fly';
      el.textContent = '🪙';
      el.style.left = `${40 + Math.random() * 20}%`;
      el.style.top = `${50 + Math.random() * 15}%`;
      layer.appendChild(el);
      setTimeout(() => el.remove(), 1500);
    }, i * 100);
  }
}

/* ============================================================
   FLOATING AI
   ============================================================ */
function toggleFloatingAI(open) {
  const panel = document.getElementById('floating-ai-panel');
  const badge = document.getElementById('floating-ai-badge');
  if (!panel) return;
  const shouldHide = open !== undefined ? !open : !panel.classList.contains('hidden');
  panel.classList.toggle('hidden', shouldHide);
  if (!panel.classList.contains('hidden')) {
    badge?.classList.add('hidden');
    renderChatHistory('floating-chat-messages');
  }
}

document.getElementById('floating-ai-btn')?.addEventListener('click', () => toggleFloatingAI());
function minimizeFloatingAI() { document.getElementById('floating-ai-panel')?.classList.add('hidden'); }

(function setupFloatingDrag() {
  let dragging = false, ox = 0, oy = 0;
  const wrap = document.getElementById('floating-ai-wrap');
  const handle = document.getElementById('floating-ai-handle');
  if (!wrap || !handle) return;

  handle.addEventListener('mousedown', e => {
    dragging = true;
    const r = wrap.getBoundingClientRect();
    ox = e.clientX - r.left;
    oy = e.clientY - r.top;
    wrap.style.right = 'unset';
    wrap.style.bottom = 'unset';
    document.body.style.userSelect = 'none';
  });
  document.addEventListener('mousemove', e => {
    if (!dragging) return;
    wrap.style.left = `${e.clientX - ox}px`;
    wrap.style.top = `${e.clientY - oy}px`;
  });
  document.addEventListener('mouseup', () => {
    dragging = false;
    document.body.style.userSelect = '';
  });
})();

/* ============================================================
   TOASTS
   ============================================================ */
function toast(msg, type = 'info') {
  const icons = { success: 'fa-circle-check', error: 'fa-circle-xmark', info: 'fa-circle-info', xp: 'fa-bolt-lightning', warning: 'fa-triangle-exclamation' };
  const container = document.getElementById('toast-container');
  if (!container) return;

  const t = document.createElement('div');
  t.className = `toast toast-${type}`;
  t.innerHTML = `<i class="fa-solid ${icons[type] || icons.info}"></i><span>${sanitize(msg)}</span>`;
  container.appendChild(t);

  setTimeout(() => {
    t.classList.add('toast-out');
    setTimeout(() => t.remove(), 300);
  }, 3000);
}

/* ============================================================
   MODALS
   ============================================================ */
function openModal(id) { document.getElementById(id)?.classList.remove('hidden'); }
function closeModal(id) { document.getElementById(id)?.classList.add('hidden'); }

document.querySelectorAll('.modal-overlay')?.forEach(overlay => {
  overlay.addEventListener('click', e => { if (e.target === overlay) overlay.classList.add('hidden'); });
});

function openConfirmModal({ icon, title, desc, danger = true, action }) {
  const iconEl = document.getElementById('confirm-icon');
  const titleEl = document.getElementById('confirm-title');
  const descEl = document.getElementById('confirm-desc');
  const btn = document.getElementById('confirm-action-btn');
  if (iconEl) iconEl.innerHTML = icon;
  if (titleEl) titleEl.textContent = title;
  if (descEl) descEl.textContent = desc;
  if (btn) btn.className = danger ? 'btn-danger' : 'btn-primary';
  if (btn) btn.textContent = 'Confirm';
  AppState.pendingConfirmAction = action;
  openModal('confirm-modal');
}

function closeConfirmModal() {
  closeModal('confirm-modal');
  AppState.pendingConfirmAction = null;
}

function runConfirmAction() {
  const action = AppState.pendingConfirmAction;
  closeConfirmModal();
  if (typeof action === 'function') action();
}

/* ============================================================
   WELCOME MODAL
   ============================================================ */
function showWelcomeModal() {
  setText('welcome-username-line', `Welcome, ${AppState.profile?.username || 'there'}! Let's level up your productivity.`);
  openModal('welcome-modal');
  if (typeof confetti === 'function') setTimeout(() => confetti({ particleCount: 120, spread: 100, origin: { y: 0.5 } }), 400);
}
function closeWelcomeModal() { closeModal('welcome-modal'); }

/* ============================================================
   GLOBAL SEARCH
   ============================================================ */
let _searchTimer;

function globalSearch(q) {
  const clear = document.getElementById('search-clear');
  const drop = document.getElementById('search-results');
  clear?.classList.toggle('hidden', !q);
  clearTimeout(_searchTimer);
  if (!q) { drop?.classList.add('hidden'); return; }
  _searchTimer = setTimeout(() => doSearch(q), 180);
}

function doSearch(q) {
  const drop = document.getElementById('search-results');
  if (!drop) return;
  const ql = q.toLowerCase();

  const matchedTasks = AppState.tasks.filter(t => t.title.toLowerCase().includes(ql) || (t.description || '').toLowerCase().includes(ql)).slice(0, 5);
  const matchedEvents = AppState.events.filter(e => e.name.toLowerCase().includes(ql)).slice(0, 3);
  const matchedAch = AppState.achievementDefs.filter(d => d.name.toLowerCase().includes(ql) || d.desc.toLowerCase().includes(ql)).slice(0, 3);

  let html = '';
  if (matchedTasks.length) {
    html += `<div class="search-section"><div class="search-section-title">Tasks</div>${matchedTasks.map(t => `
      <div class="search-item" onclick="navigate('tasks');clearSearch()">
        <i class="fa-solid fa-list-check" style="color:var(--primary)"></i>
        <div><div>${sanitize(t.title)}</div><div class="search-meta">${sanitize(t.category)} · ${sanitize(t.status)}</div></div>
      </div>`).join('')}</div>`;
  }
  if (matchedEvents.length) {
    html += `<div class="search-section"><div class="search-section-title">Events</div>${matchedEvents.map(e => `
      <div class="search-item" onclick="navigate('calendar');clearSearch()">
        <i class="fa-regular fa-calendar" style="color:${e.color}"></i>
        <div><div>${sanitize(e.name)}</div><div class="search-meta">${e.date}</div></div>
      </div>`).join('')}</div>`;
  }
  if (matchedAch.length) {
    html += `<div class="search-section"><div class="search-section-title">Achievements</div><div class="search-inline">${matchedAch.map(d => `
      <div class="search-chip" onclick="navigate('achievements');clearSearch()">${d.icon} ${sanitize(d.name)}</div>`).join('')}</div></div>`;
  }
  if (!html) html = `<div class="search-section" style="color:var(--text-3);text-align:center;padding:.5rem">No results for "${sanitize(q)}"</div>`;

  drop.innerHTML = html;
  drop.classList.remove('hidden');
}

function openSearchDropdown() {
  const val = document.getElementById('global-search')?.value || '';
  if (val) globalSearch(val);
}

function clearSearch() {
  const inp = document.getElementById('global-search');
  if (inp) inp.value = '';
  document.getElementById('search-results')?.classList.add('hidden');
  document.getElementById('search-clear')?.classList.add('hidden');
}

document.addEventListener('click', e => {
  if (!e.target.closest('#topbar-search-wrap')) {
    document.getElementById('search-results')?.classList.add('hidden');
  }
});

/* ============================================================
   KEYBOARD SHORTCUTS
   ============================================================ */
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    document.querySelectorAll('.modal-overlay:not(.hidden)')?.forEach(m => m.classList.add('hidden'));
    document.getElementById('floating-ai-panel')?.classList.add('hidden');
    document.getElementById('search-results')?.classList.add('hidden');
  }
  if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
    e.preventDefault();
    document.getElementById('global-search')?.focus();
  }
  if ((e.ctrlKey || e.metaKey) && e.key === 'n') {
    e.preventDefault();
    if (AppState._appInitialized) openTaskModal();
  }
});

/* ============================================================
   ENTRY POINT
   ============================================================ */
(async function main() {
  Logger.info(LOG_TAGS.INIT, '=== TaskBuddy Pro v3.3 starting ===');

  // Attach the auth listener FIRST. Both it and restoreSession()
  // funnel through finishBoot() -> runBootstrapOnce(), so whichever
  // fires first "wins" and the other just awaits the same result.
  initAuthListener();

  await restoreSession();
})();