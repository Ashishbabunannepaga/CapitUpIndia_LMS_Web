import { LoadingScreen, SkeletonHeader, TableSkeleton } from "@/components/motion/skeletons";

export default function LeadsLoading() {
  return (
    <LoadingScreen label="Loading leads…">
      <SkeletonHeader eyebrow="Pipeline" title="Leads" />
      <TableSkeleton />
    </LoadingScreen>
  );
}
