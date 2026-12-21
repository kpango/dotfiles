# dockers/gcloud.Dockerfile: google-cloud-cli with the GKE auth plugin.
{ core, c }:

{
  packages = core.shell ++ c.cloud;
}
