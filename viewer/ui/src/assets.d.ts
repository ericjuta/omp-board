/** Vite resolves a stylesheet import to an emitted asset; it is used for its side effect. */
declare module "*.css" {
  const stylesheet: string
  export default stylesheet
}
