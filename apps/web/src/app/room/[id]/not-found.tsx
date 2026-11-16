import Link from "next/link";
import { House } from "@phosphor-icons/react/dist/ssr";

import classes from "@/styles/components/room.module.scss";
import grid from "@/styles/layout/grid.module.scss";

export default function InvalidRoom() {
  return (
    <div className={grid.gridContainer}>
      <div className={classes.userVideo}>
        <div className={classes.status} role="status">
          <h2>This meeting link isn&apos;t valid</h2>
          <p>Meeting codes look like abc-defg-hij. Check the link you were sent.</p>
          <Link className={classes.homeLink} href="/">
            <House weight="bold" aria-hidden />
            <span>Back to the start page</span>
          </Link>
        </div>
      </div>
    </div>
  );
}
