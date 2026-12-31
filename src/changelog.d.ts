declare module '*CHANGELOG.md' {
  const releases: readonly import('./model/changelog').Release[];
  export default releases;
}
