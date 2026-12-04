/**
 * Visibility rules shared by tools, the panel, and the index.
 *
 * Memory is project-scoped: a record is visible when it belongs to the current
 * project or to the user scope. Drafts are never visible to the model — they
 * are unconfirmed notes and may be wrong.
 *
 * @module dsh-memnote/scope
 */

/** Whether a record belongs to the given project (or is global to the user). */
export function inProject(record, projectKey) {
  if (record?.scope === 'user') return true
  return typeof projectKey === 'string' && record?.projectKey === projectKey
}

/**
 * Whether a record may be read/searchable by the model.
 * @param {object} record - record to test.
 * @param {string} projectKey - current project key.
 * @param {boolean} [allProjects] - explicit cross-project opt-in.
 * @param {boolean} [includeDrafts] - explicit draft opt-in (panel only).
 */
export function visibleToModel(record, projectKey, allProjects = false, includeDrafts = false) {
  if (record === null || typeof record !== 'object') return false
  if (!includeDrafts && record.status !== 'confirmed') return false
  if (record.status === 'archived' || record.status === 'deprecated') return false
  return allProjects || inProject(record, projectKey)
}