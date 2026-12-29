variable "RELEASE_VERSION" {
  default = ""
}

group "default" {
  targets = ["release"]
}

target "windows-workspace" {
  context = "."
  dockerfile = "native/workspace/Dockerfile.windows"
  platforms = ["linux/amd64"]
}

target "release" {
  context = "."
  dockerfile = "packaging/Dockerfile"
  contexts = { windows = "target:windows-workspace" }
  args = { RELEASE_VERSION = RELEASE_VERSION }
  platforms = ["linux/amd64"]
  output = ["type=local,dest=dist"]
}
