// The Worker imports each built widget (dist/widgets/<name>/index.html, from
// `npm run build:widgets`) as a string with Vite's ?raw suffix, then serves
// it as a ui:// resource. This tells TypeScript what such an import is.
declare module "*.html?raw" {
  const html: string;
  export default html;
}
