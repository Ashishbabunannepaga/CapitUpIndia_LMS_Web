import { BoardSkeleton, LoadingScreen, SkeletonHeader } from "@/components/motion/skeletons";

export default function TasksLoading() {
  return (
    <LoadingScreen label="Loading tasks…">
      <SkeletonHeader eyebrow="Workspace" title="Task Grid" />
      <BoardSkeleton />
    </LoadingScreen>
  );
}
