// Vite's `?raw` imports, which the tests use to read checked-in files as text.
declare module "*.yaml?raw" {
  const text: string;
  export default text;
}
