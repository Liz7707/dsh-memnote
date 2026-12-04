import assert from 'node:assert/strict'
import test from 'node:test'
import { inProject, visibleToModel } from '../lib/scope.js'

const confirmed = { id: 'a', status: 'confirmed', scope: 'project', projectKey: '/repo/a' }
const otherProject = { id: 'b', status: 'confirmed', scope: 'project', projectKey: '/repo/b' }
const userWide = { id: 'c', status: 'confirmed', scope: 'user' }
const draft = { id: 'd', status: 'draft', scope: 'project', projectKey: '/repo/a' }
const archived = { id: 'e', status: 'archived', scope: 'project', projectKey: '/repo/a' }

test('records belong to their project or to the user scope', () => {
  assert.equal(inProject(confirmed, '/repo/a'), true)
  assert.equal(inProject(otherProject, '/repo/a'), false)
  assert.equal(inProject(userWide, '/repo/a'), true)
})

test('the model sees confirmed records of this project and user scope only', () => {
  assert.equal(visibleToModel(confirmed, '/repo/a'), true)
  assert.equal(visibleToModel(userWide, '/repo/a'), true)
  assert.equal(visibleToModel(otherProject, '/repo/a'), false)
  assert.equal(visibleToModel(otherProject, '/repo/a', true), true)
})

test('drafts and archived records are invisible to the model by default', () => {
  assert.equal(visibleToModel(draft, '/repo/a'), false)
  assert.equal(visibleToModel(draft, '/repo/a', false, true), true)
  assert.equal(visibleToModel(archived, '/repo/a'), false)
})