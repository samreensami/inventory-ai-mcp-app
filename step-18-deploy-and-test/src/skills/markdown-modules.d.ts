// The Worker bundles each skill file (src/skills/<skill>/**/*.md) as a string
// with Vite's ?raw suffix: a Worker has no file system to read them from at
// run time. This tells TypeScript what such an import is.
declare module "*.md?raw" {
  const markdown: string;
  export default markdown;
}
