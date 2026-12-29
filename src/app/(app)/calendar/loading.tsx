import { CalendarSkeleton, LoadingScreen, SkeletonHeader } from "@/components/motion/skeletons";

export default function CalendarLoading() {
  return (
    <LoadingScreen label="Loading calendar…">
      <SkeletonHeader eyebrow="Workspace" title="Calendar" action={false} />
      <CalendarSkeleton />
    </LoadingScreen>
  );
}
