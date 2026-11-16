"use client";

import { Fragment } from "react";

import JoinMeeting from "@/components/JoinMeeting";
import MediaNotice from "@/components/MediaNotice";
import NewMeeting from "@/components/NewMeeting";
import classes from "@/styles/pages/callReadyPage.module.scss";

export default function HomePage() {
  return (
    <Fragment>
      <MediaNotice />
      <div className={classes.layout}>
        <JoinMeeting />
        <NewMeeting />
      </div>
    </Fragment>
  );
}
