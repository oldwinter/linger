package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownTextField

@Composable
internal fun CreateRoomSheet(
    onDismiss: () -> Unit,
    onConfirm: (name: String, description: String) -> Unit,
) {
    var name by remember { mutableStateOf("") }
    var description by remember { mutableStateOf("") }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.rooms_create_title),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
            TownTextField(
                value = name,
                onValueChange = { name = it },
                label = stringResource(R.string.rooms_create_name_hint),
                placeholder = stringResource(R.string.rooms_create_name_hint),
                singleLine = true,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
            )
            TownTextField(
                value = description,
                onValueChange = { description = it },
                label = stringResource(R.string.rooms_create_topic_hint),
                placeholder = stringResource(R.string.rooms_create_topic_hint),
                singleLine = true,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                keyboardActions = KeyboardActions(
                    onDone = {
                        if (name.isNotBlank()) {
                            onConfirm(name.trim(), description.trim())
                        }
                    },
                ),
            )
            Spacer(Modifier.height(2.dp))
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.common_cancel),
                    onClick = onDismiss,
                    modifier = Modifier.weight(1f),
                )
                TownPrimaryButton(
                    label = stringResource(R.string.common_create),
                    enabled = name.isNotBlank(),
                    onClick = { onConfirm(name.trim(), description.trim()) },
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}
