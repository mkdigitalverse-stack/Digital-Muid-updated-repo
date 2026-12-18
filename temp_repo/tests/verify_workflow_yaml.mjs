import fs from 'node:fs';
import path from 'node:path';
import yaml from 'yaml';

const workflowsDir = path.resolve(process.cwd(), '.github/workflows');
if (!fs.existsSync(workflowsDir)) {
  console.error('Workflows directory not found:', workflowsDir);
  process.exit(1);
}

const workflowFiles = fs.readdirSync(workflowsDir)
  .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
  .sort();

if (workflowFiles.length === 0) {
  console.error('No workflow YAML files found in', workflowsDir);
  process.exit(1);
}

for (const filename of workflowFiles) {
  const filePath = path.join(workflowsDir, filename);
  const content = fs.readFileSync(filePath, 'utf8');
  const parsed = yaml.parse(content);
  const jobCount = Object.keys(parsed?.jobs || {}).length;
  console.log(`YAML_PARSER_VERIFIED: pkg=yaml, version=latest, file=${path.relative(process.cwd(), filePath)}, jobs=${jobCount}`);
  if (jobCount === 0) {
    console.error('Workflow has 0 jobs parsed:', filename);
    process.exit(1);
  }
}

console.log(`SUCCESS: All ${workflowFiles.length} workflow YAML files successfully parsed by real YAML parser.`);
