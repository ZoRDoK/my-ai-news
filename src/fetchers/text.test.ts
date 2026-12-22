import { describe, it, expect } from 'vitest';
import { stripHtml, asArray, compactWhitespace, truncate } from './text';

describe('stripHtml', () => {
  it('removes HTML tags', () => {
    expect(stripHtml('<p>Hello <b>world</b></p>')).toBe('Hello world');
  });

  it('decodes HTML entities', () => {
    expect(stripHtml('foo &amp; bar &lt; baz &gt; qux')).toBe('foo & bar < baz > qux');
  });

  it('decodes quotes', () => {
    expect(stripHtml('&quot;hello&quot; &#x27;world&#x27;')).toBe('"hello" \'world\'');
  });

  it('handles Reddit RSS content with tables', () => {
    const input = '<table><tr><td><a href="/r/test"><img src="x.png"></a></td><td><div class="md"><p>Post text here</p></div> submitted by <a href="/u/user">/u/user</a></td></tr></table>';
    expect(stripHtml(input)).toContain('Post text here');
    expect(stripHtml(input)).toContain('submitted by');
  });

  it('returns empty string for tags-only input', () => {
    expect(stripHtml('<br><div></div>')).toBe('');
  });
});

describe('asArray', () => {
  it('returns empty array for undefined', () => {
    expect(asArray(undefined)).toEqual([]);
  });

  it('returns empty array for null', () => {
    expect(asArray(null as unknown as string)).toEqual([]);
  });

  it('wraps single value', () => {
    expect(asArray('hello')).toEqual(['hello']);
  });

  it('returns array unchanged', () => {
    expect(asArray([1, 2, 3])).toEqual([1, 2, 3]);
  });
});

describe('compactWhitespace', () => {
  it('collapses multiple spaces', () => {
    expect(compactWhitespace('hello    world')).toBe('hello world');
  });

  it('collapses newlines', () => {
    expect(compactWhitespace('hello\n\nworld')).toBe('hello world');
  });

  it('trims', () => {
    expect(compactWhitespace('  hello  ')).toBe('hello');
  });
});

describe('truncate', () => {
  it('returns short strings unchanged', () => {
    expect(truncate('hello', 10)).toBe('hello');
  });

  it('returns strings exactly at the limit unchanged', () => {
    expect(truncate('abcdefghijkl', 12)).toBe('abcdefghijkl');
  });

  it('truncates long strings to the limit, keeping the prefix', () => {
    expect(truncate('hello world this is long', 12)).toBe('hello world…');
  });

  it('trims trailing whitespace before appending the ellipsis', () => {
    expect(truncate('hello world  ', 12)).toBe('hello world…');
  });
});
