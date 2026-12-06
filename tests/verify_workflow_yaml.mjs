import fs from 'node:fs';
import path from 'node:path';
import yaml from 'yaml';

const filePath = path.resolve(process.cwd(), '.github/workflows/postgres-v4-3-migration-tests.yml');
if (!fs.existsSync(filePath)) {
  console.error('Workflow file not found:', filePath);
  process.exit(1);
}

const content = fs.readFileSync(filePath, 'utf8');
const parsed = yaml.parse(content);
const jobCount = Object.keys(parsed.jobs || {}).length;
console.log(`YAML_PARSER_VERIFIED: pkg=yaml, version=latest, file=${path.relative(process.cwd(), filePath)}, jobs=${jobCount}`);
if (jobCount === 0) {
  console.error('Workflow has 0 jobs parsed');
  process.exit(1);
}
console.log('SUCCESS: Workflow YAML successfully parsed by real YAML parser.');
