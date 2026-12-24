export const FOLDER_LANDING_FILES = ['index.html', 'index.htm', 'README.md', 'readme.md'];

/**
 * The file a folder opens with. Entries arrive in path order, so until `index.html` or a later
 * path has loaded, a partial tree cannot tell which file that is.
 */
export function folderDefaultPath(
  filePaths: ReadonlySet<string>,
  firstPath: string | undefined,
  lastPath: string | undefined,
  treeComplete: boolean,
): string | undefined {
  if (!treeComplete && (lastPath ?? '') < 'index.html') return undefined;
  return FOLDER_LANDING_FILES.find((path) => filePaths.has(path)) ?? firstPath;
}
