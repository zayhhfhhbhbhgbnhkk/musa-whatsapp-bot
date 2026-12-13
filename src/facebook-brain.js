// facebook-brain.js — Facebook Brain seeding (Worker C, 2026-12-13).
// DEV ONLY module doc note: no secrets here, no live network in tests.
//
// HONEST LIMITS — read before promising anything to the owner:
// - Basic profile (name / email / photo) from GET /me needs NO Facebook
//   app review: any user who signs in with Facebook can grant it.
// - Reading the Pages a user manages (GET /me/accounts) needs the
//   pages_show_list / pages_read_engagement permissions and, for
//   production (non-tester) users, Facebook app review. Until review
//   passes, /me/accounts returns an OAuthException for real users and
//   this module seeds PROFILE-ONLY (see pagesError) — it does NOT
//   claim full Page analysis anywhere. Full Page analysis (posts,
//   about, services, hours) is the next step after app review.
// - The access token is used for two Graph calls in this call only:
//   it is never stored, never logged, and never put in the business
//   object or the returned summary.
//
// ROUTE SPEC (for Worker A — wire this in server.js, do NOT wire here):
//   POST /api/business/:id/facebook/seed
//   Auth: Bearer user session (must own the business) or super-admin.
//   Body: { accessToken } — the user's Facebook user access token
//     from their Firebase Facebook sign-in.
//   Behaviour: load the business, call seedFromFacebook({ business,
//     accessToken }), saveBusiness(business), return the result.
//   Responses:
//     200  result summary { seeded, profile, page, pagesError }
//     400  no / empty accessToken in the body
//     401  bad / expired Facebook token
//     503  Firebase / Facebook module unavailable (Worker A's call)
//   The token must never be written to the store, logs, or the reply
//   beyond the call itself.
'use strict';

const GRAPH_BASE = 'https://graph.facebook.com/v19.0';
const FETCH_TIMEOUT_MS = 10000;

const PAGES_REVIEW_MESSAGE =
  'Facebook Pages could not be read — the app needs Facebook review for Page access. Your profile was still used.';

// One Graph GET with a 10-second timeout. No retries: a failed call is
// reported to the caller, never silently repeated.
async function graphGet(fetchImpl, url, accessToken) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + accessToken },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

function plainErrorMessage(err) {
  if (err && typeof err.message === 'string' && err.message.trim()) return err.message.trim();
  return 'Facebook request failed.';
}

function isOAuthException(payload) {
  const err = payload && payload.error;
  return !!err && (err.type === 'OAuthException' || typeof err.code === 'number');
}

function errWithStatus(message, status) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// Seed a business's Brain from the owner's Facebook sign-in.
// Mutates `business` in place; the caller saves it (saveBusiness).
// Returns { seeded: 'profile+pages' | 'profile',
//           profile: { name, email, photoURL },
//           page: { id, name, category, about } | null,
//           pagesError: string | null }.
// Throws: 400 (no token), 401 (bad/expired token on /me).
async function seedFromFacebook({ business, accessToken, fetchImpl }) {
  if (!business || typeof business !== 'object') {
    throw errWithStatus('Business is required.', 400);
  }
  if (!accessToken || typeof accessToken !== 'string' || !accessToken.trim()) {
    throw errWithStatus('Facebook access token is required.', 400);
  }
  const fetchFn = fetchImpl || fetch;
  const token = accessToken.trim();

  // (a) Basic profile — needs no app review.
  let profileRes;
  try {
    profileRes = await graphGet(
      fetchFn,
      GRAPH_BASE + '/me?fields=id,name,email,picture{url}',
      token
    );
  } catch (e) {
    if (e && e.name === 'AbortError') {
      throw errWithStatus('Facebook sign-in check timed out — please try again.', 502);
    }
    throw errWithStatus('Facebook could not be reached — please try again.', 502);
  }
  if (!profileRes || !profileRes.ok) {
    // Any /me failure means the sign-in itself is bad or expired:
    // there is nothing safe to seed from.
    throw errWithStatus(
      'Facebook sign-in expired — please sign in with Facebook again.',
      401
    );
  }
  const profileData = (await profileRes.json()) || {};
  const profile = {
    name: typeof profileData.name === 'string' ? profileData.name : '',
    email: typeof profileData.email === 'string' ? profileData.email : '',
    photoURL:
      profileData.picture && profileData.picture.data &&
      typeof profileData.picture.data.url === 'string'
        ? profileData.picture.data.url
        : '',
  };

  // Pre-fill the business name from the profile, only if it is empty.
  if ((!business.name || !String(business.name).trim()) && profile.name) {
    business.name = profile.name;
  }

  // (b) Pages the user manages — needs app review in production, so a
  // failure here must never lose the profile seed above.
  let page = null;
  let pagesError = null;
  try {
    const pagesRes = await graphGet(
      fetchFn,
      GRAPH_BASE + '/me/accounts?fields=id,name,category,about,picture{url}&limit=5',
      token
    );
    if (!pagesRes || !pagesRes.ok) {
      const payload = pagesRes && typeof pagesRes.json === 'function'
        ? await pagesRes.json().catch(() => null)
        : null;
      if (isOAuthException(payload)) {
        pagesError = PAGES_REVIEW_MESSAGE;
      } else if (payload && payload.error && payload.error.message) {
        pagesError = String(payload.error.message);
      } else {
        pagesError = 'Facebook Pages could not be read. Your profile was still used.';
      }
    } else {
      const pagesData = (await pagesRes.json()) || {};
      const pages = Array.isArray(pagesData.data) ? pagesData.data : [];
      if (pages.length > 0) {
        const first = pages[0] || {};
        page = {
          id: typeof first.id === 'string' ? first.id : '',
          name: typeof first.name === 'string' ? first.name : '',
          category: typeof first.category === 'string' ? first.category : '',
          about: typeof first.about === 'string' ? first.about : '',
        };

        // Merge into brainSummary — only fill EMPTY fields, never wipe
        // anything the owner (or an earlier seed) already taught.
        if (!business.brainSummary || typeof business.brainSummary !== 'object') {
          business.brainSummary = {};
        }
        if (!business.brainSummary.name && page.name) business.brainSummary.name = page.name;
        if (!business.brainSummary.category && page.category) {
          business.brainSummary.category = page.category;
        }

        if (!Array.isArray(business.brainMemory)) business.brainMemory = [];
        const aboutPart = page.about
          ? ' About the page: ' + page.about
          : '';
        business.brainMemory.push({
          role: 'brain',
          text: 'Your business was set up from your Facebook page ' +
            page.name + ' (' + (page.category || 'no category given') + ').' +
            aboutPart,
          at: new Date().toISOString(),
        });

        business.facebookSeed = {
          pageId: page.id,
          pageName: page.name,
          category: page.category,
          about: page.about || '',
          profileName: profile.name,
          seededAt: new Date().toISOString(),
        };
      }
    }
  } catch (e) {
    // Network / timeout / parse failure on the Pages call: profile-only.
    if (e && e.name === 'AbortError') {
      pagesError = 'Facebook Pages request timed out. Your profile was still used.';
    } else {
      pagesError = plainErrorMessage(e) === 'Facebook request failed.'
        ? 'Facebook Pages could not be read. Your profile was still used.'
        : plainErrorMessage(e);
    }
  }

  return {
    seeded: page ? 'profile+pages' : 'profile',
    profile,
    page,
    pagesError,
  };
}

module.exports = { seedFromFacebook };
