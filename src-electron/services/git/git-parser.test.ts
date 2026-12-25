import { describe, expect, it } from 'vitest'
import { parseGitRawNumstatOutput } from './git-parser'

describe('parseGitRawNumstatOutput', () => {
  it('parses raw status entries and numstat binary paths', () => {
    expect(parseGitRawNumstatOutput([
      ':100644 100644 69e982b 0000000 M',
      'package-lock.json',
      ':100644 100644 c0338e7 0000000 M',
      'src/icon.png',
      '10\t0\tpackage-lock.json',
      '-\t-\tsrc/icon.png',
      '',
    ].join('\0'))).toEqual({
      entries: [
        {
          status: 'modified',
          oldPath: null,
          path: 'package-lock.json',
          srcOid: null,
          dstOid: null,
        },
        {
          status: 'modified',
          oldPath: null,
          path: 'src/icon.png',
          srcOid: null,
          dstOid: null,
        },
      ],
      binaryPaths: new Set(['src/icon.png']),
    })
  })

  it('captures full src and dst oids from --full-index raw headers', () => {
    const srcOid = 'a'.repeat(40)
    const dstOid = 'b'.repeat(40)
    expect(parseGitRawNumstatOutput([
      `:100644 100644 ${srcOid} ${dstOid} M`,
      'src/file.ts',
      '1\t1\tsrc/file.ts',
      '',
    ].join('\0'))).toEqual({
      entries: [
        {
          status: 'modified',
          oldPath: null,
          path: 'src/file.ts',
          srcOid,
          dstOid,
        },
      ],
      binaryPaths: new Set(),
    })
  })

  it('maps all-zero and abbreviated oids to null', () => {
    const srcOid = 'c'.repeat(40)
    expect(parseGitRawNumstatOutput([
      `:100644 100644 ${srcOid} ${'0'.repeat(40)} M`,
      'src/dirty.ts',
      ':100644 100644 69e982b 0123456 M',
      'src/abbrev.ts',
      '1\t1\tsrc/dirty.ts',
      '1\t1\tsrc/abbrev.ts',
      '',
    ].join('\0'))).toEqual({
      entries: [
        {
          status: 'modified',
          oldPath: null,
          path: 'src/dirty.ts',
          srcOid,
          dstOid: null,
        },
        {
          status: 'modified',
          oldPath: null,
          path: 'src/abbrev.ts',
          srcOid: null,
          dstOid: null,
        },
      ],
      binaryPaths: new Set(),
    })
  })

  it('captures oids on renamed entries', () => {
    const srcOid = 'd'.repeat(40)
    const dstOid = 'e'.repeat(40)
    expect(parseGitRawNumstatOutput([
      `:100644 100644 ${srcOid} ${dstOid} R100`,
      'old.ts',
      'new.ts',
      '0\t0\t',
      'old.ts',
      'new.ts',
      '',
    ].join('\0'))).toEqual({
      entries: [
        {
          status: 'renamed',
          score: 100,
          oldPath: 'old.ts',
          path: 'new.ts',
          srcOid,
          dstOid,
        },
      ],
      binaryPaths: new Set(),
    })
  })

  it('parses renamed raw entries and binary rename numstat records', () => {
    expect(parseGitRawNumstatOutput([
      ':100644 100644 b6fc4c6 b6fc4c6 R100',
      'old name.bin',
      'new name.bin',
      '-\t-\t',
      'old name.bin',
      'new name.bin',
      '',
    ].join('\0'))).toEqual({
      entries: [
        {
          status: 'renamed',
          score: 100,
          oldPath: 'old name.bin',
          path: 'new name.bin',
          srcOid: null,
          dstOid: null,
        },
      ],
      binaryPaths: new Set(['old name.bin', 'new name.bin']),
    })
  })

  it('reads unknown statuses as unsupported and ignores a score of other statuses', () => {
    const entries = parseGitRawNumstatOutput(
      ':100644 100644 a b X\0unknown.ts\0:100644 100644 a b M100\0changed.ts\0',
    ).entries
    expect(entries.map(({ status, score, path }) => ({ status, score, path }))).toEqual([
      { status: 'unsupported', score: undefined, path: 'unknown.ts' },
      { status: 'modified', score: undefined, path: 'changed.ts' },
    ])
  })

  it('throws for missing paths, empty paths and invalid scores', () => {
    const parse = (fields: string) => () => parseGitRawNumstatOutput(`:100644 100644 a b ${fields}`)
    expect(parse('M')).toThrow('missing a path')
    expect(parse('R100\0old.ts\0')).toThrow('missing a path')
    expect(parse('M\0\0')).toThrow('empty path')
    expect(parse('Rabc\0old.ts\0new.ts\0')).toThrow('invalid score')
    expect(parse('Cabc\0old.ts\0copy.ts\0')).toThrow('invalid score')
  })

  it('returns no entries for empty raw numstat output', () => {
    expect(parseGitRawNumstatOutput('')).toEqual({
      entries: [],
      binaryPaths: new Set(),
    })
  })
})
