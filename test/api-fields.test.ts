import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { buildTools } from '../src/tools/index.js'
import { loadConfig } from '../src/config.js'
import { StubClient } from './helpers/stub-client.js'

// The request fields Venice's API spec documents, by schema. CI compares this file with the live
// spec every week; scripts/check-api-fields.sh --write updates it.
const spec = JSON.parse(readFileSync(new URL('./fixtures/api-fields.json', import.meta.url), 'utf8')) as {
  schemas: Record<string, string[]>
}

const tools = buildTools(new StubClient().asClient(), loadConfig({ VENICE_API_KEY: 'test-key' }))

interface Mapping {
  tool: string
  schema: string
  /** Fields the schema documents that the tool doesn't take yet. */
  gaps: string[]
  /** Fields the tool takes that the schema doesn't document, and why. */
  extras: Record<string, string>
}

const MAPPINGS: Mapping[] = [
  {
    tool: 'venice_video_quote',
    schema: 'QuoteVideoRequest',
    gaps: ['draft', 'draft_task_id', 'image_url'],
    extras: {
      reference_image_count: 'Quote-only, for models billed per reference image. The spec does not list it.',
    },
  },
  {
    tool: 'venice_video_generate',
    schema: 'QueueVideoRequest',
    gaps: [
      'compression',
      'creativity',
      'draft',
      'draft_task_id',
      'enhancement_model',
      'grain',
      'h264_output',
      'halo',
      'image_references',
      'image_strength',
      'keyframes',
      'noise',
      'output_format',
      'realism',
      'recover_detail',
      'reference_document_urls',
      'sharp',
      'slowdown_factor',
      'softness',
      'target_fps',
    ],
    extras: {
      seed: 'In the tool since the first release. The spec does not list it.',
    },
  },
]

function fieldsOf(name: string): string[] {
  const tool = tools.find((t) => t.name === name)
  if (!tool) throw new Error(`tool not found: ${name}`)
  return Object.keys(tool.inputSchema)
}

describe('tool fields match the API spec', () => {
  for (const { tool, schema, gaps, extras } of MAPPINGS) {
    describe(`${tool} and ${schema}`, () => {
      const documented = spec.schemas[schema] ?? []
      const taken = fieldsOf(tool)

      it('has the schema in test/fixtures/api-fields.json', () => {
        assert.notEqual(documented.length, 0, `add ${schema} to test/fixtures/api-fields.json, then run scripts/check-api-fields.sh --write`)
      })

      it('takes every documented field, apart from its known gaps', () => {
        const dropped = documented.filter((field) => !taken.includes(field) && !gaps.includes(field))
        assert.deepEqual(dropped, [], `${schema} documents fields ${tool} would drop: add them to the tool, or to its gaps`)
      })

      it('takes no undocumented field, apart from its known extras', () => {
        const undocumented = taken.filter((field) => !documented.includes(field) && !(field in extras))
        assert.deepEqual(undocumented, [], `${tool} takes fields ${schema} does not document: fix the name, or add it to its extras`)
      })

      it('lists no gap or extra that no longer applies', () => {
        const closedGaps = gaps.filter((field) => taken.includes(field) || !documented.includes(field))
        assert.deepEqual(closedGaps, [], 'remove these from gaps')
        const staleExtras = Object.keys(extras).filter((field) => !taken.includes(field) || documented.includes(field))
        assert.deepEqual(staleExtras, [], 'remove these from extras')
      })
    })
  }
})
