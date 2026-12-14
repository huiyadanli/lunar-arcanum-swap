import { readFileSync } from 'node:fs';

// 仅用于本仓库的结构演练。触发器内部也有分号，需要一起交给 D1。
export function schemaStatements(name) {
  return readFileSync(new URL('../cf/migrations/' + name + '.sql', import.meta.url), 'utf8')
    .replace(/--[^\n]*/g, '')
    .match(/\s*CREATE TRIGGER[^]*?END;|[^;]+;/g)
    .map((s) => s.trim());
}
