import { useNavigate, useParams } from "@solidjs/router";
import { onMount } from "solid-js";
import { spaceFormsPath } from "~/lib/space-path";
import { spaceRoute } from "~/lib/space-shell-route";

export const route = spaceRoute({ navigation: "forms" });

export default function SpaceEntriesIndexRoute() {
  const params = useParams<{ space_id: string }>();
  const navigate = useNavigate();
  const spaceId = () => params.space_id || "";

  onMount(() => {
    if (spaceId()) {
      navigate(spaceFormsPath(spaceId()), { replace: true });
    }
  });

  return null;
}
