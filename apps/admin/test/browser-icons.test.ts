import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const adminRoot = join(__dirname, '..')
const html = readFileSync(join(adminRoot, 'index.html'), 'utf8')

const iconHref = (match: RegExp) =>
  [...html.matchAll(/<link\s[^>]*>/g)]
    .map(([tag]) => tag)
    .filter((tag) => match.test(tag))
    .map((tag) => /href="([^"]+)"/.exec(tag)?.[1])

describe('admin browser icons', () => {
  it.each([
    ['an SVG icon', /rel="icon"[^>]*type="image\/svg\+xml"/, '/favicon.svg'],
    ['an ICO fallback', /rel="icon"[^>]*sizes="32x32"/, '/favicon.ico'],
    ['an Apple touch icon', /rel="apple-touch-icon"/, '/apple-touch-icon.png']
  ])('links %s that exists in public/', (_name, match, href) => {
    expect(iconHref(match)).toEqual([href])
    expect(existsSync(join(adminRoot, 'public', href))).toBe(true)
  })
})
