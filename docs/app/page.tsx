// Keep the development entry point aligned with the static host.
import { redirect } from "next/navigation";

export default function Home() {
  redirect("/readme");
}
