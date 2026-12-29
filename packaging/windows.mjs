import { readFileSync, writeFileSync } from 'node:fs';
import { Format, NtExecutableResource, calculateCheckSumForPE } from 'pe-library';
import { Data, Resource } from 'resedit';

const [, , exePath, version] = process.argv;
if (process.argv.length !== 4) {
  console.error('Usage: node packaging/windows.mjs <path-to-compiled-exe> <version>');
  process.exit(1);
}

const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[\da-z-]+(?:\.[\da-z-]+)*)?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i.exec(version);
if (!match || match.slice(1, 4).some((part) => Number(part) > 0xffff)) {
  throw new Error(`Expected a semantic version with 16-bit components, got ${version}`);
}
const [major, minor, patch] = match.slice(1, 4).map(Number);

const file = readFileSync(exePath);
const binary = file.byteLength === file.buffer.byteLength ? file.buffer : Uint8Array.from(file).buffer;
const dos = Format.getImageDosHeader(binary);
const nt = Format.getImageNtHeadersByDosHeader(binary, dos);
if (!dos.isValid() || !nt.isValid() || nt.fileHeader.machine !== 0x8664) {
  throw new Error('Expected a Bun Windows x64 executable');
}

const directories = nt.optionalHeaderDataDirectory;
const resourceDirectory = Format.ImageDirectoryEntry.Resource;
const { virtualAddress } = directories.get(resourceDirectory);
const sections = Array.from(Format.ImageSectionHeaderArray.from(
  binary, nt.fileHeader.numberOfSections, dos.newHeaderAddress + nt.getSectionHeaderOffset(),
));
const info = sections.find((section) => section.name === '.rsrc' && section.virtualAddress === virtualAddress);
if (!info || !sections.some((section) => section.name === '.bun' && section.sizeOfRawData)) {
  throw new Error('Expected .rsrc and compiled .bun sections');
}
if (directories.get(Format.ImageDirectoryEntry.Certificate).size) {
  throw new Error('Set Windows resources before signing the executable');
}

// Bun puts .bun after .rsrc. Parse only .rsrc and overwrite it in place so section addresses cannot move.
const { pointerToRawData: offset, sizeOfRawData, virtualSize } = info;
const section = { info, data: binary.slice(offset, offset + sizeOfRawData) };
const resources = NtExecutableResource.from({
  getAllSections: () => [section],
  getSectionByEntry: (entry) => entry === resourceDirectory ? section : null,
});

const title = 'OMP Conductor';
const lang = 1033;
const icons = Data.IconFile.from(readFileSync(new URL('../assets/pelican.ico', import.meta.url)))
  .icons.map(({ data }) => data);
for (const group of Resource.IconGroupEntry.fromEntries(resources.entries)) {
  Resource.IconGroupEntry.replaceIconsForResource(resources.entries, group.id, group.lang, icons);
}

const versionMS = major * 0x10000 + minor;
const versionLS = patch * 0x10000;
Resource.VersionInfo.create(lang, {
  fileVersionMS: versionMS,
  fileVersionLS: versionLS,
  productVersionMS: versionMS,
  productVersionLS: versionLS,
  fileFlagsMask: 0x3f,
  fileFlags: match[4] ? Resource.VersionFileFlags.Prerelease : 0,
  fileOS: Resource.VersionFileOS.NT_Windows32,
  fileType: Resource.VersionFileType.App,
}, [{
  lang,
  codepage: 1200,
  values: {
    CompanyName: 'chaorenex1',
    FileDescription: title,
    FileVersion: version,
    InternalName: 'omp-conductor',
    OriginalFilename: 'omp-conductor.exe',
    ProductName: title,
    ProductVersion: version,
  },
}]).outputToResourceEntries(resources.entries);

const resourceData = resources.generateResourceData(virtualAddress, nt.optionalHeader.fileAlignment, true);
if (resourceData.rawSize > virtualSize) {
  throw new Error('Windows resources do not fit in the existing .rsrc section');
}
new Uint8Array(binary, offset, sizeOfRawData).set(new Uint8Array(resourceData.bin));
directories.set(resourceDirectory, { virtualAddress, size: resourceData.rawSize });
calculateCheckSumForPE(binary, true);
writeFileSync(exePath, new Uint8Array(binary));
