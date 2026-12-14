import { timingSafeEqual } from 'node:crypto';
import { draftContentHash } from '../common/draft-revision.js';

const PLATFORMS = ['instagram', 'facebook', 'threads'];
const PERMALINK_RULES = {
  instagram: {
    hosts: new Set(['instagram.com', 'www.instagram.com']),
    path: /^\/(?:p|reel)\/[A-Za-z0-9_-]+\/?$/u,
  },
  facebook: {
    hosts: new Set(['facebook.com', 'www.facebook.com', 'm.facebook.com']),
    path: /^\/(?:[^/]+\/(?:posts|photos|videos)\/[^/]+|reel\/[^/]+|share\/[pr]\/[^/]+)\/?$/u,
  },
  threads: {
    hosts: new Set(['threads.net', 'www.threads.net', 'threads.com', 'www.threads.com']),
    path: /^\/@[^/]+\/post\/[^/]+\/?$/u,
  },
};

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

// Unlike the Studio intake guard, external-publication write-back is a
// machine-only reconciliation endpoint. It fails closed when no token is
// configured and an Origin header never substitutes for the token.
export function createExternalPublicationGuard({ token = '' } = {}) {
  const expected = String(token || '');
  return (req, res, next) => {
    if (!expected) {
      return res.status(503).json({ error: 'Write-back publikasi eksternal belum dikonfigurasi.' });
    }
    const provided = req.get?.('x-gapura-intake-token') || '';
    if (!provided || !safeEqual(provided, expected)) {
      return res.status(401).json({ error: 'Token intake tidak valid atau tidak disertakan.' });
    }
    req.gapuraIntake = true;
    return next();
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizePermalink(platform, value) {
  if (typeof value !== 'string' || value.length > 500) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const rule = PERMALINK_RULES[platform];
  if (!rule || url.protocol !== 'https:' || url.username || url.password || url.port
      || url.search || url.hash || !rule.hosts.has(url.hostname.toLowerCase())
      || !rule.path.test(url.pathname)) {
    return null;
  }
  url.hostname = url.hostname.toLowerCase();
  return url.href;
}

function comparablePermalink(value) {
  return typeof value === 'string' ? value.replace(/\/+$/u, '') : value;
}

export function validateExternalPublicationBody(body, { now = new Date() } = {}) {
  if (!isPlainObject(body)
      || Object.keys(body).some((key) => !['expected_revision', 'targets'].includes(key))
      || typeof body.expected_revision !== 'string'
      || !/^[a-f0-9]{64}$/u.test(body.expected_revision)
      || !isPlainObject(body.targets)) {
    return { error: 'Body write-back tidak valid.' };
  }

  const entries = Object.entries(body.targets);
  if (!entries.length || entries.some(([platform]) => !PLATFORMS.includes(platform))) {
    return { error: 'Target publikasi eksternal tidak valid.' };
  }

  const targets = {};
  for (const [platform, target] of entries) {
    if (!isPlainObject(target)
        || Object.keys(target).some((key) => !['permalink', 'published_at'].includes(key))) {
      return { error: `Target ${platform} tidak valid.` };
    }
    const permalink = normalizePermalink(platform, target.permalink);
    if (!permalink) return { error: `Permalink ${platform} tidak valid.` };

    let publishedAt = null;
    if (target.published_at !== undefined) {
      if (typeof target.published_at !== 'string') {
        return { error: `published_at ${platform} tidak valid.` };
      }
      publishedAt = new Date(target.published_at);
      if (Number.isNaN(publishedAt.getTime())
          || publishedAt.getTime() < Date.UTC(2020, 0, 1)
          || publishedAt.getTime() > now.getTime() + 5 * 60 * 1000) {
        return { error: `published_at ${platform} tidak valid.` };
      }
    }
    targets[platform] = { permalink, publishedAt };
  }

  return { expectedRevision: body.expected_revision, targets };
}

function httpResult(status, body) {
  return { httpStatus: status, body };
}

export async function recordExternalPublication({ pool, draftId, body = {}, now = new Date() }) {
  const validated = validateExternalPublicationBody(body, { now });
  if (validated.error) return httpResult(400, { error: validated.error });

  const client = await pool.connect();
  let transaction = false;
  try {
    await client.query('BEGIN');
    transaction = true;

    const { rows: drafts } = await client.query(
      'SELECT * FROM drafts WHERE id = $1 FOR UPDATE',
      [draftId],
    );
    if (!drafts.length) {
      await client.query('ROLLBACK');
      transaction = false;
      return httpResult(404, { error: 'Draf tidak ditemukan.' });
    }

    const draft = drafts[0];
    if (validated.expectedRevision !== draftContentHash(draft)) {
      await client.query('ROLLBACK');
      transaction = false;
      return httpResult(409, { error: 'Draf telah berubah. Muat ulang dan tinjau konten terbaru sebelum write-back.' });
    }
    if (!['draft', 'approved', 'scheduled', 'published'].includes(draft.status)) {
      await client.query('ROLLBACK');
      transaction = false;
      return httpResult(409, { error: 'Status draf tidak dapat direkonsiliasi sebagai publikasi eksternal.' });
    }

    const { rows: existingTargets } = await client.query(
      `SELECT id, platform, account_id, status, remote_id, container_id, permalink,
              error_message, attempts, published_at, schedule_id
       FROM publication_targets
       WHERE draft_id = $1
       ORDER BY id ASC
       FOR UPDATE`,
      [draftId],
    );

    const byPlatform = new Map(PLATFORMS.map((platform) => [platform, []]));
    for (const target of existingTargets) byPlatform.get(target.platform)?.push(target);

    // Refuse to paper over contradictory published evidence already in the
    // database. This also makes a conflicting write-back a no-change 409.
    for (const platform of PLATFORMS) {
      const publishedPermalinks = new Set(
        byPlatform.get(platform)
          .filter((target) => target.status === 'published')
          .map((target) => comparablePermalink(target.permalink)),
      );
      if (publishedPermalinks.size > 1 || publishedPermalinks.has(null)) {
        await client.query('ROLLBACK');
        transaction = false;
        return httpResult(409, { error: `Target ${platform} memiliki permalink terbit yang bertentangan.` });
      }
    }

    const updates = [];
    for (const [platform, requested] of Object.entries(validated.targets)) {
      const rows = byPlatform.get(platform);
      if (!rows.length) {
        await client.query('ROLLBACK');
        transaction = false;
        return httpResult(409, { error: `Target ${platform} belum terkonfigurasi untuk draf ini.` });
      }

      const published = rows.filter((target) => target.status === 'published');
      if (published.length) {
        if (comparablePermalink(published[0].permalink) !== comparablePermalink(requested.permalink)) {
          await client.query('ROLLBACK');
          transaction = false;
          return httpResult(409, { error: `Permalink ${platform} bertentangan dengan publikasi yang sudah tercatat.` });
        }
        continue;
      }

      if (rows.some((target) => ['publishing', 'unknown'].includes(target.status))) {
        await client.query('ROLLBACK');
        transaction = false;
        return httpResult(409, { error: `Target ${platform} berstatus tidak pasti; rekonsiliasi manual sebelum write-back.` });
      }
      if (rows.length !== 1) {
        await client.query('ROLLBACK');
        transaction = false;
        return httpResult(409, { error: `Target ${platform} ambigu karena ada lebih dari satu akun.` });
      }

      updates.push({ platform, target: rows[0], requested });
    }

    const changedTargets = [];
    for (const { platform, target, requested } of updates) {
      const publishedAt = requested.publishedAt || now;
      const { rows: [updated] } = await client.query(
        `UPDATE publication_targets
         SET status = 'published',
             permalink = $2,
             error_message = NULL,
             published_at = $3,
             publish_attempted_at = COALESCE(publish_attempted_at, $3),
             updated_at = NOW()
         WHERE id = $1
         RETURNING id, platform, account_id, status, remote_id, container_id, permalink,
                   error_message, attempts, published_at, schedule_id`,
        [target.id, requested.permalink, publishedAt],
      );
      changedTargets.push({
        platform,
        previous_status: target.status,
        permalink: updated.permalink,
        published_at: updated.published_at,
      });
      const index = existingTargets.findIndex((entry) => String(entry.id) === String(updated.id));
      existingTargets[index] = updated;
    }

    const publishedPlatforms = new Set(
      existingTargets.filter((target) => target.status === 'published').map((target) => target.platform),
    );
    const complete = publishedPlatforms.has('instagram') && publishedPlatforms.has('facebook');
    let draftStatus = draft.status;
    let draftChanged = false;

    if (complete && draft.status !== 'published') {
      const latestPublishedAt = existingTargets
        .filter((target) => ['instagram', 'facebook'].includes(target.platform) && target.status === 'published')
        .map((target) => new Date(target.published_at))
        .filter((date) => !Number.isNaN(date.getTime()))
        .sort((a, b) => b - a)[0] || now;
      await client.query(
        "UPDATE drafts SET status = 'published', needs_review = FALSE, updated_at = NOW() WHERE id = $1",
        [draftId],
      );
      await client.query(
        `UPDATE scheduled_posts
         SET status = 'success', published_at = COALESCE(published_at, $2), error_message = NULL
         WHERE draft_id = $1 AND status = 'pending'`,
        [draftId, latestPublishedAt],
      );
      draftStatus = 'published';
      draftChanged = true;
    }

    if (changedTargets.length || draftChanged) {
      await client.query(
        `INSERT INTO audit_log (entity, entity_id, action, actor, payload)
         VALUES ('draft', $1, 'external_publication_recorded', 'claude_intake', $2)`,
        [draftId, JSON.stringify({
          content_hash: validated.expectedRevision,
          targets: changedTargets,
          draft_status: draftStatus,
        })],
      );
    }

    await client.query('COMMIT');
    transaction = false;
    return httpResult(200, {
      status: 'success',
      draftId,
      draft_status: draftStatus,
      idempotent: changedTargets.length === 0 && !draftChanged,
      targets: existingTargets,
    });
  } catch (error) {
    if (transaction) await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
