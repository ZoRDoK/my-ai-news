import { XMLParser } from 'fast-xml-parser';

/** Shared XML parser for RSS/Atom feeds */
export const rssParser = new XMLParser({
  ignoreAttributes: false,
  processEntities: true,
  trimValues: true,
  attributeNamePrefix: '@_',
});

/** Parse an RSS/Atom XML string into a plain object */
export function parseRssXml(xml: string): Record<string, unknown> {
  return rssParser.parse(xml) as Record<string, unknown>;
}
