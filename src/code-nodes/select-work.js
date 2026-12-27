'use strict';
// Select work: new story leads, plus edits to stored items that change
// something material (a number, a name, a negation, the headline, correction
// language). Typo fixes are recorded and go no further.

const { materialChange } = require('../lib/changes');

const out = (json) => ({ json });

function story(row, revision, reasons) {
  return {
    story_id: `${row.item_id}r${revision}`,
    item_id: row.item_id,
    cluster_id: row.cluster_id,
    revision,
    is_update: revision > 1,
    change_reasons: reasons || [],
    title: row.title,
    body: row.body,
    url: row.url,
    published_at: row.published_at,
    // for an edit, the moment the edit was seen, so delay is measured from it
    first_seen_at: row.seen_at || row.first_seen_at,
    norm_hash: row.norm_hash,
    source_id: row.source_id,
    source_name: row.source_name,
    source_kind: row.source_kind,
    settles_series: row.settles_series || [],
  };
}

function run(items) {
  const r = (items[0] && items[0].json && items[0].json.r) || {};
  const stories = [];
  const material = [];
  for (const row of r.new_items || []) {
    if (row.is_lead) stories.push(story(row, row.cluster_revision || 1, null));
  }
  for (const row of r.changed_items || []) {
    const verdict = materialChange({ title: row.old_title, body: row.old_body }, { title: row.title, body: row.body });
    const revision = verdict.material ? (row.cluster_revision || 1) + 1 : row.cluster_revision || 1;
    material.push({
      item_id: row.item_id, item_revision: row.item_revision, cluster_id: row.cluster_id,
      cluster_revision: revision, material: verdict.material, reasons: verdict.reasons,
    });
    // Only items that were in play get a second look: a lead the model saw, or a
    // duplicate riding on one. Edits to items that never matched stay quiet.
    if (verdict.material && row.cluster_id) stories.push(story(row, revision, verdict.reasons));
  }
  if (!stories.length && !material.length) return [];
  return [out({ stories, material })];
}

module.exports = { run };
