module.exports = {
  hooks: {
    readPackage(pkg) {
      if (pkg.name === 'better-auth' && pkg.peerDependenciesMeta?.vitest?.optional) {
        // Shelf uses Better Auth at runtime and does not import its Vitest test utilities.
        delete pkg.peerDependencies.vitest;
        delete pkg.peerDependenciesMeta.vitest;
      }
      return pkg;
    },
  },
};
